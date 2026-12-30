// The OpenCode 2 host for the tasklist sidecar. It feeds session events to the core, calls the
// sidecar model, and serves the list to the sidebar. See README.md.
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createFileStore } from "../sidecar-core/file-store.js"
import { textGenerator } from "../sidecar-core/generate.ts"
import { claimLocation } from "../sidecar-core/ownership.ts"
import { runRequest } from "../sidecar-core/request.ts"
import { describeStatus, readSettings } from "../sidecar-core/settings.js"
import { createSidecar, timeoutAfter, type Host } from "../sidecar-core/sidecar.js"
import { tasklistJob } from "../jobs/tasklist/index.js"
import { formatCompactionContext } from "../jobs/tasklist/prompt.js"
import { taskActions } from "./actions.ts"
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
  "session.moved",
  "session.revert.committed",
] as const

export default Plugin.define({
  id: "tasklist-sidecar",
  async setup(ctx) {
    const settings = readSettings(ctx.options)
    const { signal, takeOver, release } = claimLocation("tasklist-sidecar", ctx.location)
    takeOver()
    stopLegacyCopy(ctx.location)
    const store = createFileStore(STATE_DIRECTORY)
    const problems = new Map<string, string>()
    const tasksOf = (sessionID: string) => (store.load(sessionID)?.data ?? tasklistJob.emptyData()).list.tasks
    const generate = textGenerator(ctx, settings)
    const updating = new Map<string, AbortSignal>()

    const turns = await followTurns(ctx, signal)
    const host: Host = {
      ...store,
      ...turns.host,
      readMessages: (sessionID, stop = signal, mode) =>
        runRequest(stop, async () => toMessages(await ctx.session.context({ sessionID }, { signal: stop }), mode)),
      async generate(prompt, stop, sessionID) {
        if (!actions.refreshing(sessionID)) {
          updating.set(sessionID, stop)
          updated(sessionID)
        }
        try {
          return await runRequest(stop, () => generate(prompt, stop))
        } finally {
          if (updating.get(sessionID) === stop) updating.delete(sessionID)
          if (stop.aborted) updated(sessionID)
        }
      },
      log(sessionID, entry) {
        store.log(sessionID, { ...settings, ...entry })
        if (typeof entry.problem === "string") problems.set(sessionID, entry.problem)
        else if ("report" in entry) problems.delete(sessionID)
        else if (!("retry" in entry)) return
        updated(sessionID)
      },
    }

    const compacted = new Set<string>()
    await injectAfterCompaction(ctx, compacted, tasksOf)

    const sidecar = createSidecar({
      job: tasklistJob, host, signal,
      timeout: timeoutAfter(LOOK_TIMEOUT_MINUTES, "Update"),
    })
    const actions = taskActions(ctx, { signal, tasksOf, refresh: sidecar.refresh, invalidate: turns.invalidate, updated })
    const rpc = await ctx.rpc.register(TasklistSidecar, {
      async list(input) {
        const { sessionID } = input as { sessionID: string }
        return {
          tasks: tasksOf(sessionID),
          ...describeStatus(settings, problems.get(sessionID)),
          ...(actions.refreshing(sessionID) ? { refreshing: true } : updating.has(sessionID) ? { updating: true } : {}),
        }
      },
      refresh: actions.refresh,
      sendOpen: actions.sendOpen,
    })

    function updated(sessionID: string) {
      if (!signal.aborted) void rpc.events.emit("updated", { sessionID }).catch(() => {
        if (!signal.aborted) console.error("tasklist-sidecar: could not notify the sidebar")
      })
    }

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
    signal.addEventListener("abort", () => clearInterval(pruning))
    void followSessions(ctx, { sidecar, tree, compacted, turns, actions }, signal)
    return release
  },
})

/** Versions before the shared core registered the running copy here, so an update can find one that never got its cleanup. */
function stopLegacyCopy({ directory, workspaceID }: Context["location"]) {
  const shared = globalThis as { [key: symbol]: Map<string, AbortController> | undefined }
  const running = shared[Symbol.for("tasklist-sidecar.running")]
  const key = JSON.stringify([directory, workspaceID])
  running?.get(key)?.abort()
  running?.delete(key)
}

// A summary can lose the list, so the first model call after a compaction gets it once. It goes in as
// the last message, because a system prompt that differs for one call breaks the prompt cache.
async function injectAfterCompaction(
  ctx: Context,
  compacted: Set<string>,
  tasksOf: (sessionID: string) => Parameters<typeof formatCompactionContext>[0],
) {
  await ctx.session.hook("context", (event) => {
    if (!compacted.delete(event.sessionID)) return
    const text = formatCompactionContext(tasksOf(event.sessionID))
    if (text) event.messages.push({ role: "user", content: [{ type: "text", text }] })
  })
}

interface Followers {
  sidecar: ReturnType<typeof createSidecar>
  actions: ReturnType<typeof taskActions>
  tree: ReturnType<typeof createSessionTree>
  /** Sessions whose next model call gets the list. */
  compacted: Set<string>
  turns: Awaited<ReturnType<typeof followTurns>>
}

async function followSessions(ctx: Context, { sidecar, tree, compacted, turns, actions }: Followers, signal: AbortSignal) {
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
      } else if (event.type === "session.deleted" || event.type === "session.moved" || event.type === "session.revert.committed") {
        turns.forget(sessionID)
        actions.forget(sessionID)
        sidecar.forget(sessionID)
        compacted.delete(sessionID)
      } else if (isStateEvent(event)) {
        if (event.type === "session.archived") {
          turns.invalidate(sessionID, event.created)
          if (actions.refreshing(sessionID)) sidecar.forget(sessionID)
          actions.forget(sessionID)
        }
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
