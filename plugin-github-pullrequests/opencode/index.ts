import { mkdir, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { Context } from "@opencode/plugin/promise/plugin"
import { createFileStore } from "../sidecar-core/file-store.js"
import { claimLocation } from "../sidecar-core/ownership.ts"
import { reminderMetadata } from "../sidecar-core/reminder.ts"
import { isOwnRootSession } from "../sidecar-core/session.ts"
import { readPullRequest, type ReadPullRequest } from "../scripts/github.ts"
import { logFileName, readFailedSteps } from "../scripts/job-log.ts"
import { resultLinks } from "../scripts/links.ts"
import { createMonitor, POLL_MS, type Followed } from "../scripts/monitor.ts"
import { gh } from "./gh.ts"
import { linkedResults } from "./messages.ts"
import { PullRequests } from "./rpc.ts"

const ID = "pullrequests-sidecar"
/** How far back a sweep looks for results that finished while the plugin was not running. */
const RECENT_MS = 15 * 60_000
const EVENTS = [
  "session.tool.success",
  "session.shell.ended",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "session.moved",
] as const

export default Plugin.define({
  id: ID,
  setup: ctx => followPullRequests(ctx),
})

const readWithGh: ReadPullRequest = (url, signal) => readPullRequest(url, signal, gh)
const readLogWithGh = (url: string, jobID: string, signal: AbortSignal) => readFailedSteps(url, jobID, signal, gh)

export async function followPullRequests(ctx: Context, read = readWithGh, readLog = readLogWithGh) {
  const { directory, workspaceID } = ctx.location
  const { signal, takeOver, release } = claimLocation(ID, ctx.location)
  const workspace = workspaceID === undefined ? "local" : `workspace-${encodeURIComponent(workspaceID)}`
  const stateDirectory = join(homedir(), ".opencode", ID, workspace)
  const requests = createFileStore(join(stateDirectory, "tracked"))
  const candidates = createFileStore(join(stateDirectory, "candidates"))
  const load = (sessionID: string): Followed => ({
    requests: requests.load(sessionID)?.data ?? {},
    candidates: candidates.load(sessionID)?.data ?? {},
  })
  const problems = new Map<string, string>()
  /** Results that a look has handed to the monitor. */
  const handled = new Set<string>()
  /** The last update of each session that a sweep has read. */
  const swept = new Map<string, number>()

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
      const pullRequests = Object.entries(load(sessionID).requests).map(([url, { pullRequest }]) => pullRequest ?? { url })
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
    load, read,
    async change(sessionID, change) {
      const before = load(sessionID)
      const after = change(before)
      // The new list goes first, so a stop in between only asks GitHub once more.
      if (after.requests !== before.requests) requests.save(sessionID, { seen: [], data: after.requests })
      if (after.candidates !== before.candidates) candidates.save(sessionID, { seen: [], data: after.candidates })
    },
    async saveLog(url, jobID, stop) {
      const log = await readLog(url, jobID, stop)
      // The temporary folder of OpenCode, which an agent reads without asking.
      const folder = join(tmpdir(), "opencode")
      await mkdir(folder, { recursive: true })
      const path = join(folder, logFileName(jobID))
      await writeFile(path, log, { mode: 0o600 })
      return path
    },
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

  if (!takeOver()) return rpc.dispose()

  async function findRoot(sessionID: string) {
    let info = await session(sessionID)
    while (info && info.time.archived === undefined && inLocation(info)) {
      if (!info.parentID) return info.id
      info = await session(info.parentID)
    }
  }

  /** The pull requests of a subagent belong to the main session. */
  async function look(sessionID: string) {
    const rootID = await findRoot(sessionID)
    const info = rootID && await session(sessionID)
    if (!info) return
    const messages = await ctx.session.context({ sessionID }, { signal })
    // A fork inherits conversation history. It did not create the parent's pull requests.
    const own = info.fork ? messages.filter(({ time }) => time.created >= info.time.created) : messages
    const since = Date.now() - RECENT_MS
    await Promise.all(linkedResults(own).map(async ({ id, urls, time }) => {
      const key = `${sessionID}:${id}`
      if (signal.aborted || time.returnedAt < since || handled.has(key)) return
      handled.add(key)
      await monitor.found(rootID, urls, time)
    }))
  }

  function stopFollowing(sessionID: string) {
    monitor.forget(sessionID)
    problems.delete(sessionID)
    updated(sessionID)
  }

  async function followEvents() {
    for await (const event of ctx.event.subscribe({ types: [...EVENTS], signal })) {
      if (signal.aborted) return
      if (event.location && (event.location.directory !== directory || event.location.workspaceID !== workspaceID)) continue
      const { sessionID } = event.data
      switch (event.type) {
        case "session.deleted":
          stopFollowing(sessionID)
          requests.removeState(sessionID)
          candidates.removeState(sessionID)
          break
        case "session.archived":
        case "session.moved":
          stopFollowing(sessionID)
          break
        case "session.unarchived":
          if (await follows(sessionID)) void monitor.poll(sessionID).catch(report)
          break
        case "session.tool.success":
          if (event.data.content.some(part => part.type === "text" && resultLinks(part.text).length)) void look(sessionID).catch(report)
          break
        case "session.shell.ended":
          if (resultLinks(event.data.output.output).length) void look(sessionID).catch(report)
      }
    }
  }

  /** Finds results that finished while no event could reach the plugin. */
  async function sweepRecent() {
    const since = Date.now() - RECENT_MS
    let cursor: string | undefined
    do {
      // Omit parentID to include children; OpenCode orders the pages by time.updated.
      const page = await ctx.session.list({ directory, archived: false, order: "desc", cursor }, { signal })
      for (const { id, time } of page.data) {
        if (signal.aborted || time.updated < since) return
        if (swept.get(id) === time.updated) continue
        await look(id)
        swept.set(id, time.updated)
      }
      cursor = page.cursor?.next ?? undefined
    } while (cursor && !signal.aborted)
  }

  async function pollSaved() {
    let cursor: string | undefined
    do {
      const page = await ctx.session.list({ directory, parentID: null, archived: false, cursor }, { signal })
      for (const info of page.data) {
        if (signal.aborted) return
        if (inLocation(info) && isOwnRootSession(info, directory)) await monitor.poll(info.id).catch(report)
      }
      cursor = page.cursor?.next ?? undefined
    } while (cursor && !signal.aborted)
  }

  let isSweeping = false
  async function sweep() {
    if (isSweeping || signal.aborted) return
    isSweeping = true
    await Promise.allSettled([sweepRecent().catch(report), pollSaved().catch(report)])
    isSweeping = false
  }

  const timer = setInterval(sweep, POLL_MS)
  timer.unref()
  signal.addEventListener("abort", () => clearInterval(timer))
  void followEvents().catch(report)
  void sweep()
  return async () => {
    release()
    await rpc.dispose()
  }
}
