// The OpenCode 2 host for the tasklist sidecar. It feeds session events to the core, calls the
// sidecar model, and serves the list to the sidebar. See README.md.
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createFileStore } from "../../core/file-store.js"
import { readSettings, type Settings } from "../../core/settings.js"
import { createSidecar, type Host } from "../../core/sidecar.js"
import { tasklistJob } from "../../jobs/tasklist/index.js"
import { formatTaskContext } from "../../jobs/tasklist/prompt.js"
import { toMessages } from "./messages.ts"
import { TasklistSidecar } from "./rpc.ts"
import { createSessionTree } from "./session-tree.ts"
import { followTurns, TURN_EVENTS } from "./turns.ts"

const STATE_DIRECTORY = join(homedir(), ".opencode", "tasklist-sidecar")
// A retry sends a queued request to the back. Give a slow model the full wait in one request.
const LOOK_TIMEOUT_MINUTES = 9
/** Sessions per request: subagents of one parent, or recent sessions of one directory. */
const MAX_LISTED = 50
const PRUNE_INTERVAL_MS = 60_000

// What only changes how a session looks from the outside, for example its title.
const STATE_EVENTS = [
  "session.created",
  "session.renamed",
  "session.viewed",
  "session.archived",
  "session.unarchived",
] as const

const EVENT_TYPES = [
  ...STATE_EVENTS,
  ...TURN_EVENTS,
  "session.compaction.ended",
  "session.deleted",
  "session.revert.committed",
] as const

// OpenCode can load the plugin again and drop the older copy without its cleanup, for example when a
// config change and a reload overlap. Two copies would then follow each session. The global is shared
// by every copy, also when OpenCode imports the module anew. It holds the running copy per location.
const RUNNING = Symbol.for("tasklist-sidecar.running")
const shared = globalThis as { [RUNNING]?: Map<string, AbortController> }

export default Plugin.define({
  id: "tasklist-sidecar",
  async setup(ctx) {
    const settings = readSettings(ctx.options)
    const controller = takeOver(ctx.location)
    const store = createFileStore(STATE_DIRECTORY)
    const problems = new Map<string, string>()
    const tasksOf = (sessionID: string) => (store.load(sessionID)?.data ?? tasklistJob.emptyData()).list.tasks

    // The sidebar reads the list through this method, so it works against a remote server.
    const rpc = await ctx.rpc.register(TasklistSidecar, {
      list: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const problem = problems.get(sessionID)
        // The contract has no undefined: a key without text fails the whole call.
        return { tasks: tasksOf(sessionID), ...describe(settings), ...(problem === undefined ? {} : { problem }) }
      },
    })

    const turns = await followTurns(ctx, controller.signal)
    const host: Host = {
      ...store,
      ...turns.host,
      readMessages: async (sessionID) => toMessages(await ctx.session.context({ sessionID })),
      async generate(prompt, signal) {
        const model = { ...settings.model, variant: settings.effort }
        return (await ctx.experimental.generate.text({ model, prompt }, { signal })).text
      },
      log(sessionID, entry) {
        store.log(sessionID, { ...settings, ...entry })
        if (typeof entry.problem === "string") problems.set(sessionID, entry.problem)
        else if ("report" in entry) problems.delete(sessionID)
        else return
        void rpc.events.emit("updated", { sessionID })
      },
    }

    const compacted = new Set<string>()
    await injectAfterCompaction(ctx, compacted, tasksOf)

    const sidecar = createSidecar({
      job: tasklistJob, host, signal: controller.signal,
      timeout: { ms: LOOK_TIMEOUT_MINUTES * 60_000, problem: `Update timed out after ${LOOK_TIMEOUT_MINUTES} minutes.` },
    })
    await ctx.session.hook("compaction", ({ sessionID }) =>
      sidecar.beforeCompaction(sessionID).catch(() => {
        // A failed transcript read must not prevent OpenCode from making room for the next step.
        console.error("tasklist-sidecar: could not read messages before compaction")
      }))
    const tree = createSessionTree({
      directory: join(STATE_DIRECTORY, "sessions"),
      location: ctx.location.directory,
      now: Date.now,
      get: (sessionID) => ctx.session.get({ sessionID }),
      children: async (parentID) => (await ctx.session.list({ parentID, limit: MAX_LISTED })).data,
      roots: async () =>
        (await ctx.session.list({ parentID: null, archived: false, directory: ctx.location.directory, limit: MAX_LISTED })).data,
    })
    void tree.refreshAll().catch(reportTreeError)
    const prune = () => void tree.prune().catch(reportTreeError)
    prune()
    const pruning = setInterval(prune, PRUNE_INTERVAL_MS)
    pruning.unref()
    controller.signal.addEventListener("abort", () => clearInterval(pruning))
    void followSessions(ctx, { sidecar, tree, compacted, turns }, controller.signal)
    return () => controller.abort()
  },
})

function takeOver({ directory, workspaceID }: Context["location"]): AbortController {
  const running = (shared[RUNNING] ??= new Map())
  const location = JSON.stringify([directory, workspaceID])
  running.get(location)?.abort()
  const controller = new AbortController()
  running.set(location, controller)
  return controller
}

function describe({ model, effort }: Settings) {
  return { model: `${model.providerID}/${model.id}`, ...(effort === undefined ? {} : { effort }) }
}

// A summary can lose the list, so the first model call after a compaction gets it once. It goes in as
// the last message, because a system prompt that differs for one call breaks the prompt cache.
async function injectAfterCompaction(
  ctx: Context,
  compacted: Set<string>,
  tasksOf: (sessionID: string) => Parameters<typeof formatTaskContext>[0],
) {
  await ctx.session.hook("context", (event) => {
    if (!compacted.delete(event.sessionID)) return
    const tasks = tasksOf(event.sessionID)
    if (tasks.length === 0) return
    const text = `Current task list, a summary added automatically after a compaction, with no new instructions:\n${formatTaskContext(tasks)}`
    event.messages.push({ role: "user", content: [{ type: "text", text }] })
  })
}

interface Followers {
  sidecar: ReturnType<typeof createSidecar>
  tree: ReturnType<typeof createSessionTree>
  /** Sessions whose next model call gets the list. */
  compacted: Set<string>
  turns: Awaited<ReturnType<typeof followTurns>>
}

async function followSessions(ctx: Context, { sidecar, tree, compacted, turns }: Followers, signal: AbortSignal) {
  if (signal.aborted) return
  try {
    for await (const event of ctx.event.subscribe({ types: [...EVENT_TYPES], signal })) {
      if (event.location?.workspaceID !== ctx.location.workspaceID) continue
      const { sessionID } = event.data
      // OpenCode writes a summary in the background, long before it applies it. Only this event says
      // that the messages are gone. The next model call may follow at once, so nothing waits here.
      if (event.type === "session.compaction.ended") {
        turns.invalidate(sessionID, event.created)
        compacted.add(sessionID)
      } else if (event.type === "session.deleted" || event.type === "session.revert.committed") {
        turns.forget(sessionID)
        sidecar.forget(sessionID)
        compacted.delete(sessionID)
      } else if (isStateEvent(event)) {
        if (event.type === "session.archived") turns.invalidate(sessionID, event.created)
      } else if (!turns.accept(sidecar, event)) continue
      void tree.refresh(sessionID).catch(reportTreeError)
    }
  } catch (error) {
    if (!signal.aborted) console.error("tasklist-sidecar: the event stream ended", error)
  }
}

type StateEvent = (typeof STATE_EVENTS)[number]

const isStateEvent = <Event extends { type: string }>(event: Event): event is Extract<Event, { type: StateEvent }> =>
  (STATE_EVENTS as readonly string[]).includes(event.type)

const reportTreeError = (error: unknown) => console.error("tasklist-sidecar: a session file was not written", error)
