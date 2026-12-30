import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createFileStore } from "../../sidecar-core/file-store.js"
import { textGenerator } from "../../sidecar-core/generate.ts"
import { claimLocation } from "../../sidecar-core/ownership.ts"
import { reminderMetadata } from "../../sidecar-core/reminder.ts"
import { isOwnRootSession } from "../../sidecar-core/session.ts"
import { readSettings } from "../../sidecar-core/settings.js"
import { createSidecar } from "../../sidecar-core/sidecar.js"
import { pullRequestJob, pullRequestURLs } from "../../jobs/pullrequests.ts"
import { readPullRequest, type ReadPullRequest } from "../../scripts/github.ts"
import { createMonitor, withPullRequests, type TrackedPullRequests } from "../../scripts/monitor.ts"
import { gh } from "./gh.ts"
import { creationEvidence } from "./messages.ts"
import { recognitionRecovery } from "./recovery.ts"
import { PullRequests, type WireList } from "./rpc.ts"

const ID = "opencode-github-pullrequests"
const POLL_MS = 60_000
const EVENTS = [
  "session.tool.success",
  "session.shell.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "session.moved",
] as const

export default Plugin.define({
  id: ID,
  setup: ctx => followPullRequests(ctx),
})

function recognitionGenerator(ctx: Context) {
  if (ctx.options.model !== undefined) return textGenerator(ctx, readSettings(ctx.options))
  const { effort } = ctx.options
  if (effort !== undefined && typeof effort !== "string") throw new Error("Expected effort as text")
  return async (prompt: string, signal: AbortSignal) => {
    if (effort === undefined) return (await ctx.experimental.generate.text({ prompt }, { signal })).text
    const { data: model } = await ctx.model.default(undefined, { signal })
    if (!model) throw new Error("OpenCode has no default model for pull request recognition")
    return textGenerator(ctx, { model: { providerID: model.providerID, id: model.id }, effort })(prompt, signal)
  }
}

const readWithGh: ReadPullRequest = (url, signal) => readPullRequest(url, signal, gh)

export async function followPullRequests(ctx: Context, read = readWithGh) {
  const { directory, workspaceID } = ctx.location
  const generate = recognitionGenerator(ctx)
  const { signal, takeOver, release } = claimLocation(ID, ctx.location)
  const workspace = workspaceID === undefined ? "local" : `workspace-${encodeURIComponent(workspaceID)}`
  const stateDirectory = join(homedir(), ".opencode", ID, workspace)
  const evidence = createFileStore(join(stateDirectory, "evidence"))
  const tracked = createFileStore(join(stateDirectory, "tracked"))
  const load = (sessionID: string): TrackedPullRequests => tracked.load(sessionID)?.data ?? {}
  const problems = new Map<string, string>()
  const roots = new Map<string, string>()
  const looking = new Map<string, Promise<void>>()
  const recoverySince = new Map<string, number>()
  const recovery = recognitionRecovery(ctx, join(stateDirectory, "recovery"), signal, async (sessionID, since) => {
    if (looking.has(sessionID)) return false
    const rootID = await findRoot(sessionID)
    if (!rootID || looking.has(sessionID) || signal.aborted) return false
    look(sessionID, rootID, since)
    return true
  })

  async function session(sessionID: string, stop = signal) {
    if (stop.aborted) return
    try {
      return await ctx.session.get({ sessionID }, { signal: stop })
    } catch {
      return // A session can disappear between an event and its lookup.
    }
  }

  function inLocation({ location }: { location: { directory: string; workspaceID?: string } }) {
    // The in-process session lookup also carries the workspace for shared directories.
    return location.directory === directory && location.workspaceID === workspaceID
  }

  async function follows(sessionID: string, stop = signal) {
    const info = await session(sessionID, stop)
    return !stop.aborted && info && inLocation(info) && isOwnRootSession(info, directory)
  }

  const rpc = await ctx.rpc.register(PullRequests, {
    async list(input) {
      const { sessionID } = input as { sessionID: string }
      // A failed lookup is an RPC error. Only an out-of-scope session has an empty list here.
      const info = await ctx.session.get({ sessionID }, { signal })
      signal.throwIfAborted()
      if (!inLocation(info) || !isOwnRootSession(info, directory)) return { pullRequests: [] }
      const pullRequests: WireList["pullRequests"] = Object.entries(load(sessionID))
        .map(([url, entry]) => entry.pullRequest ?? { url })
      const problem = problems.get(sessionID)
      return { pullRequests, ...(problem ? { problem } : {}) }
    },
  })

  function report() {
    if (!signal.aborted) console.error(`${ID}: a session update did not complete`)
  }

  function updated(sessionID: string) {
    if (!signal.aborted) void rpc.events.emit("updated", { sessionID }).catch(report)
  }

  const monitor = createMonitor({
    load,
    change: async (sessionID, change) => tracked.save(sessionID, { seen: [], data: change(load(sessionID)) }),
    read,
    async notify(sessionID, text, stop) {
      if (!(await follows(sessionID, stop))) return false
      await ctx.session.synthetic({
        sessionID, text, description: "GitHub pull request update",
        metadata: reminderMetadata(ID), delivery: "steer", resume: true,
      }, { signal: stop })
      return true
    },
    update(sessionID, changed, problem) {
      const oldProblem = problems.get(sessionID)
      if (problem) problems.set(sessionID, problem)
      else problems.delete(sessionID)
      if (changed || oldProblem !== problem) updated(sessionID)
    },
  }, signal)

  const sidecar = createSidecar({
    job: pullRequestJob, signal,
    timeout: { ms: 15 * 60_000, problem: "Pull request recognition timed out" },
    host: {
      ...evidence,
      async readMessages(sessionID, stop = signal) {
        const info = await session(sessionID, stop)
        if (!info || !inLocation(info) || info.time.archived !== undefined) return []
        const messages = await ctx.session.context({ sessionID }, { signal: stop })
        stop.throwIfAborted()
        // A fork inherits conversation history. It did not create the parent's pull requests.
        const ownMessages = info.fork
          ? messages.filter(message => message.time.created >= info.time.created)
          : messages
        const unread = creationEvidence(ownMessages, {
          seen: new Set(evidence.load(sessionID)?.seen),
          since: recoverySince.get(sessionID),
          pending: new Set(recovery.pending(sessionID)),
        })
        recovery.remember(sessionID, unread.map(message => message.id))
        return unread
      },
      save(sessionID, state) {
        const rootID = roots.get(sessionID)
        const before = rootID ? load(rootID) : {}
        const requests = withPullRequests(before, state.data)
        if (rootID && requests !== before) {
          tracked.save(rootID, { seen: [], data: requests })
          updated(rootID)
          void monitor.poll(rootID).catch(report)
        }
        evidence.save(sessionID, state)
        const seen = new Set(state.seen)
        try {
          recovery.remember(sessionID, recovery.pending(sessionID).filter(id => !seen.has(id)))
        } catch {
          // The saved seen IDs still prevent replay if cleaning up the journal fails.
          report()
        }
      },
      log(sessionID, entry) {
        if ("problem" in entry && !signal.aborted) {
          recovery.retry(sessionID)
          console.error(`${ID}: pull request recognition did not complete`)
        }
      },
      generate,
    },
  })

  await ctx.session.hook("compaction", ({ sessionID }) => sidecar.beforeCompaction(sessionID).catch(report))
  if (!takeOver()) return rpc.dispose()
  recovery.resume()

  async function findRoot(sessionID: string) {
    let info = await session(sessionID)
    while (info && info.time.archived === undefined && inLocation(info)) {
      if (!info.parentID) return info.id
      info = await session(info.parentID)
    }
  }

  function look(sessionID: string, rootID: string, since?: number) {
    if (signal.aborted) return
    roots.set(sessionID, rootID)
    if (since === undefined) recoverySince.delete(sessionID)
    else recoverySince.set(sessionID, since)
    // Recognition needs only completed tool results, not an idle turn or a reminder decision.
    const work = sidecar.turnStopped(sessionID)
    if (looking.get(sessionID) === work) return
    looking.set(sessionID, work)
    void work.finally(() => {
      if (looking.get(sessionID) !== work) return
      looking.delete(sessionID)
      recoverySince.delete(sessionID)
    }).catch(report)
  }

  async function followEvents() {
    for await (const event of ctx.event.subscribe({ types: [...EVENTS], signal })) {
      if (signal.aborted) return
      if (event.location && (event.location.directory !== directory || event.location.workspaceID !== workspaceID)) continue
      const { sessionID } = event.data
      switch (event.type) {
        case "session.deleted":
        case "session.archived":
        case "session.moved":
          for (const [origin, root] of roots) {
            if (origin !== sessionID && root !== sessionID) continue
            sidecar.forget(origin)
            roots.delete(origin)
            looking.delete(origin)
            recoverySince.delete(origin)
            recovery.retry(origin)
          }
          monitor.forget(sessionID)
          problems.delete(sessionID)
          if (event.type === "session.deleted") {
            evidence.removeState(sessionID)
            tracked.removeState(sessionID)
            recovery.remember(sessionID, [])
          }
          updated(sessionID)
          continue
        case "session.unarchived":
          if (await follows(sessionID)) void monitor.poll(sessionID).catch(report)
          continue
        case "session.tool.success":
          if (!event.data.content.some(part => part.type === "text" && pullRequestURLs(part.text).length)) continue
          break
        case "session.shell.ended":
          if (event.data.shell.status !== "exited" || event.data.shell.exit !== 0 ||
              !pullRequestURLs(event.data.output.output).length) continue
      }
      const rootID = await findRoot(sessionID)
      if (rootID) look(sessionID, rootID)
    }
  }

  let sweeping = false
  async function pollSavedSessions() {
    if (sweeping || signal.aborted) return
    sweeping = true
    try {
      let cursor: string | undefined
      do {
        const page = await ctx.session.list({ directory, parentID: null, archived: false, cursor }, { signal })
        for (const info of page.data) {
          if (signal.aborted) return
          if (inLocation(info) && isOwnRootSession(info, directory)) await monitor.poll(info.id).catch(report)
        }
        cursor = page.cursor?.next ?? undefined
      } while (cursor && !signal.aborted)
    } finally {
      sweeping = false
    }
  }

  function sweep() {
    void recovery.sweep().catch(report)
    void pollSavedSessions().catch(report)
  }
  const timer = setInterval(sweep, POLL_MS)
  timer.unref()
  signal.addEventListener("abort", () => clearInterval(timer))
  void followEvents().catch(report)
  sweep()
  return async () => {
    release()
    await rpc.dispose()
  }
}
