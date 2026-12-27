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
import { formatTasks } from "../../jobs/tasklist/tasks.js"
import { REMINDER_METADATA, toMessages } from "./messages.ts"
import { TasklistSidecar } from "./rpc.ts"
import { createSessionTree } from "./session-tree.ts"

const STATE_DIRECTORY = join(homedir(), ".opencode", "tasklist-sidecar")
// Long enough for a local model that first finishes a request of the main model.
const GENERATE_TIMEOUT_MS = 180_000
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
  "session.execution.started",
  "session.inbox.delivered",
  "session.step.ended",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.compaction.ended",
  "session.deleted",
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

    const host: Host = {
      ...store,
      readMessages: async (sessionID) => toMessages(await ctx.session.context({ sessionID })),
      generate: (prompt) => generate(ctx, settings, prompt, controller.signal),
      log(sessionID, entry) {
        store.log(sessionID, { ...settings, ...entry })
        if (typeof entry.problem === "string") problems.set(sessionID, entry.problem)
        else problems.delete(sessionID)
        void rpc.events.emit("updated", { sessionID })
      },
      canRemind: async (sessionID) => (await ctx.session.get({ sessionID })).agent !== "plan",
      async remind(sessionID, text) {
        await ctx.session.prompt({ sessionID, text, metadata: REMINDER_METADATA })
      },
    }

    const compacted = new Set<string>()
    await injectAfterCompaction(ctx, compacted, tasksOf)

    const sidecar = createSidecar({ job: tasklistJob, host, signal: controller.signal })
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
    void followSessions(ctx, { sidecar, tree, compacted }, controller.signal)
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

async function generate(ctx: Context, { model, effort }: Settings, prompt: string, stopped: AbortSignal): Promise<string> {
  const result = await ctx.experimental.generate.text(
    { model: { ...model, variant: effort }, prompt },
    { signal: AbortSignal.any([stopped, AbortSignal.timeout(GENERATE_TIMEOUT_MS)]) },
  )
  return result.text
}

// A summary can lose the list, so the first model call after a compaction gets it once. It goes in as
// the last message, because a system prompt that differs for one call breaks the prompt cache.
async function injectAfterCompaction(
  ctx: Context,
  compacted: Set<string>,
  tasksOf: (sessionID: string) => Parameters<typeof formatTasks>[0],
) {
  await ctx.session.hook("context", (event) => {
    if (!compacted.delete(event.sessionID)) return
    const tasks = tasksOf(event.sessionID)
    if (tasks.length === 0) return
    const text = `Current task list, a summary added automatically after a compaction, with no new instructions:\n${formatTasks(tasks)}`
    event.messages.push({ role: "user", content: [{ type: "text", text }] })
  })
}

interface Followers {
  sidecar: ReturnType<typeof createSidecar>
  tree: ReturnType<typeof createSessionTree>
  /** Sessions whose next model call gets the list. */
  compacted: Set<string>
}

async function followSessions(ctx: Context, { sidecar, tree, compacted }: Followers, signal: AbortSignal) {
  if (signal.aborted) return
  try {
    for await (const event of ctx.event.subscribe({ types: [...EVENT_TYPES], signal })) {
      const { sessionID } = event.data
      void tree.refresh(sessionID).catch(reportTreeError)
      // OpenCode writes a summary in the background, long before it applies it. Only this event says
      // that the messages are gone. The next model call may follow at once, so nothing waits here.
      if (event.type === "session.compaction.ended") compacted.add(sessionID)
      else if (event.type === "session.deleted") {
        sidecar.forget(sessionID)
        compacted.delete(sessionID)
      } else if (!isStateEvent(event)) {
        if (!(await isFollowed(ctx, sessionID)) || signal.aborted) continue
        // The last step of a turn holds the final message. The look at the end of the turn reads it,
        // and only that look knows that the main model has stopped.
        if (event.type === "session.step.ended" && event.data.finish !== "tool-calls") continue
        dispatch(sidecar, event.type, sessionID)
      }
    }
  } catch (error) {
    if (!signal.aborted) console.error("tasklist-sidecar: the event stream ended", error)
  }
}

// The stream carries the sessions of every location, and each location has its own copy of this
// plugin. A subagent is part of its parent's task, so it gets no list.
async function isFollowed(ctx: Context, sessionID: string): Promise<boolean> {
  try {
    const session = await ctx.session.get({ sessionID })
    return !session.parentID && session.location.directory === ctx.location.directory
  } catch {
    return false // The session was deleted after the event.
  }
}

type StateEvent = (typeof STATE_EVENTS)[number]

const isStateEvent = <Event extends { type: string }>(event: Event): event is Extract<Event, { type: StateEvent }> =>
  (STATE_EVENTS as readonly string[]).includes(event.type)

const reportTreeError = (error: unknown) => console.error("tasklist-sidecar: a session file was not written", error)

function dispatch(
  sidecar: ReturnType<typeof createSidecar>,
  type: Exclude<(typeof EVENT_TYPES)[number], StateEvent | "session.compaction.ended" | "session.deleted">,
  sessionID: string,
) {
  switch (type) {
    case "session.execution.started":
      return sidecar.turnStarted(sessionID)
    case "session.inbox.delivered":
      return void sidecar.promptDelivered(sessionID)
    case "session.step.ended":
      return void sidecar.stepEnded(sessionID)
    case "session.execution.succeeded":
      return void sidecar.turnEnded(sessionID)
    case "session.execution.interrupted":
    case "session.execution.failed":
      return void sidecar.turnStopped(sessionID)
  }
}
