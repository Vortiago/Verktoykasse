// canonical source: sidecar-core/claude-code/follow-session.ts@dfb9f62 sha256:fce1941a19029c4598aac15bbed9b7057e5cd8a296716b125779e33c86abee42 - @generated vendored copy, do not edit here
// Connects a job to one Claude Code session. A plugin says what to read and where its view is kept.
// The hooks, the model calls, the retries and the reminders stay in here.
import type { EngineInterface, On } from "claude-code"
import { createSidecar, type Host, type Job, type Message } from "../sidecar.js"
import { readTranscript, sinceCompaction, type Reading, type Row } from "./transcript.ts"

/** What a plugin keeps in `$.state` and draws from. */
export interface View<Data> {
  data: Data
  /** The last conversation row the job has read. */
  cursor?: string
  busy: boolean
  problem?: string
  updatedAt?: number
  checkedAt?: number
}

/** The scan of a plugin reads `$.state` keys only as literals, so the plugin passes its own access. */
export interface Saved<Data> {
  load(): Promise<View<Data> | null>
  update(change: (view: View<Data> | null) => View<Data>): Promise<unknown>
}

export interface Parts<Data> {
  /** The name of the plugin, as in plugin.json. */
  self: string
  job: Job<Data>
  model: string
  effort: "low" | "medium" | "high"
  timeout: { ms: number, problem: string }
  retryDelaysMs?: readonly number[]
  readTool: Reading["readTool"]
}

export interface Follower<Data> {
  parts: Parts<Data>
  /** Reads the conversation again, on the person's request. */
  refresh(): void
  /** Undefined until a session is attached, and in a run without a person. */
  live?: Live
}

type Trigger = "promptDelivered" | "turnEnded" | "turnStopped" | "refresh"

interface Live {
  look(trigger: Trigger, messageID?: string): void
  startTurn(): void
  endTurn(): void
  keepBeforeCompaction(): Promise<void>
  /** A message typed during a turn reaches the model, but never becomes a row. */
  deliver(message: Message): void
  waitsForOthers: boolean
  forget(): void
}

const SESSION = "session"
const MAX_ROWS = 4_096
const MAX_REPLY_TOKENS = 8_192

export function createFollower<Data>(parts: Parts<Data>): Follower<Data> {
  const follower: Follower<Data> = { parts, refresh: () => follower.live?.look("refresh") }
  return follower
}

/** Call it once in `register`. Nothing runs until `attachSession`. */
export function followSession<Data>(on: On, follower: Follower<Data>) {
  /** Typed during the turn, and not yet delivered to the model. */
  let typed: string[] = []
  /** The row that starts the next turn. */
  let prompt: string | undefined

  on("prompt.submit", (_, e, next) => {
    if (e.turnId && e.origin.kind !== "plugin") typed.push(e.text)
    return next(e)
  })
  on("session.append", { door: ["prompt", "delivery"] }, async (_, e, next) => {
    const appended = await next(e)
    if (e.agentId) return appended
    const text = JSON.stringify(e.message.content)
    const included = typed.filter(one => text.includes(JSON.stringify(one).slice(1, -1)))
    typed = typed.filter(one => !included.includes(one))
    if (e.door === "prompt") prompt = e.uuid
    else if (included.length) {
      follower.live?.deliver({ id: e.uuid, role: "user", text: included.join("\n\n"), isComplete: true })
    }
    return appended
  })
  on("turn.start", (_, e, next) => {
    if (!e.agentId) {
      follower.live?.startTurn()
      // A turn that starts drops the looks before it, so the look at its prompt comes after.
      if (prompt) follower.live?.look("promptDelivered", prompt)
      prompt = undefined
    }
    return next(e)
  })
  on("classic.Stop", (_, e, next) => {
    if (follower.live) {
      follower.live.waitsForOthers = Boolean(e.background_tasks?.length || e.session_crons?.length) || e.permission_mode === "plan"
    }
    return next(e)
  })
  on("turn.complete", (_, e, next) => {
    if (!e.agentId) {
      follower.live?.endTurn()
      follower.live?.look(e.reason === "answer" ? "turnEnded" : "turnStopped")
    }
    return next(e)
  })
  on("session.compact", async (_, e, next) => {
    if (!e.agentId) await follower.live?.keepBeforeCompaction()
    return next(e)
  })
  on("session.end", (_, e, next) => {
    follower.live?.forget()
    return next(e)
  })
}

/** Call it in `session.start`, which also runs again after a reload. */
export function attachSession<Data>($: EngineInterface, follower: Follower<Data>, start: { isInteractive: boolean }, saved: Saved<Data>) {
  if (!start.isInteractive) return
  const { self, job, model, effort, timeout, retryDelaysMs, readTool } = follower.parts
  const seen = new Set<string>()
  let delivered: { after: string | undefined, message: Message }[] = []
  let messages: { row: string | undefined, message: Message }[] = []
  let view: View<Data> | null = null
  let written: Promise<unknown> = Promise.resolve()
  let isRunning = false
  let looks = 0
  /** What the person can read. Another error can quote the reply. */
  const problems = new Set([timeout.problem])

  function write(change: Partial<View<Data>>) {
    written = written.then(() => saved.update(old => ({ ...(old ?? { data: job.emptyData(), busy: false }), ...change })))
      .catch(() => {})
  }

  async function readRows() {
    const rows = await $.session.messages({ last: MAX_ROWS })
    return Array.isArray(rows) ? rows as readonly Row[] : []
  }

  /** Rows up to the cursor were read before a reload. A cursor that is gone means nothing was. */
  function markSeen(rows: readonly Row[], cursor: string | undefined) {
    const last = rows.findIndex(row => row.uuid === cursor)
    const read = new Set(rows.slice(0, last + 1).map(row => row.uuid))
    for (const { row, message } of messages) if (row && read.has(row)) seen.add(message.id)
  }

  /** The last row that is read in full. One row can hold a read text and an unread tool result. */
  function cursorAfter(ids: ReadonlySet<string>) {
    const firstUnread = messages.findIndex(({ message }) => !ids.has(message.id))
    if (firstUnread === -1) return messages.findLast(({ row }) => row)?.row
    const partial = messages[firstUnread].row
    return messages.slice(0, firstUnread).findLast(({ row }) => row && row !== partial)?.row
  }

  const host: Host = {
    async readMessages() {
      await written
      const rows = await readRows()
      view = await saved.load()
      messages = sinceCompaction(rows).flatMap(row => [
        ...readTranscript([row], { self, isRunning, readTool }).map(message => ({ row: row.uuid, message })),
        ...delivered.filter(({ after }) => after === row.uuid).map(({ message }) => ({ row: undefined, message })),
      ])
      markSeen(rows, view?.cursor)
      return messages.map(({ message }) => message)
    },
    load: () => ({ seen: [...seen], data: view ? view.data : job.emptyData() }),
    save(_session, state) {
      for (const id of state.seen) seen.add(id)
      delivered = delivered.filter(({ message }) => !seen.has(message.id))
      const checkedAt = Date.now()
      const isSame = view !== null && JSON.stringify(view.data) === JSON.stringify(state.data)
      write({
        data: state.data, cursor: cursorAfter(seen) ?? view?.cursor, checkedAt,
        updatedAt: isSame && view?.updatedAt ? view.updatedAt : checkedAt,
      })
    },
    async generate(prompt, signal) {
      const reply = await $.model.complete({ model, effort, prompt, maxTokens: MAX_REPLY_TOKENS, timeoutMs: timeout.ms }, { signal })
      if (!reply.isAnswered) {
        const problem = `The ${model} request failed: ${reply.reason}`
        problems.add(problem)
        throw new Error(problem)
      }
      return reply.text
    },
    log(_session, entry) {
      if ("problem" in entry) {
        const problem = String(entry.problem)
        write({ problem: problems.has(problem) ? problem : `The ${model} reply was not usable.` })
      }
      else if ("report" in entry) write({ problem: undefined })
    },
    sleep: (ms, signal) => $.clock.sleep(ms, { signal }).catch(() => {}),
    canRemind: async () => !isRunning && !follower.live?.waitsForOthers,
    async remind(_session, text) {
      await $.prompt.submit({ text })
      return true
    },
  }
  const sidecar = createSidecar({ job, host, retryDelaysMs, timeout })

  follower.live = {
    waitsForOthers: false,
    startTurn() {
      isRunning = true
      sidecar.turnStarted(SESSION)
    },
    endTurn() { isRunning = false },
    keepBeforeCompaction: () => sidecar.beforeCompaction(SESSION).catch(() => {}),
    deliver(message) {
      void readRows().then(rows => {
        delivered.push({ after: rows.at(-1)?.uuid, message })
        this.look("promptDelivered", message.id)
      })
    },
    look(trigger, messageID) {
      if (!looks++) write({ busy: true })
      const look = trigger === "promptDelivered" ? sidecar.promptDelivered(SESSION, messageID) : sidecar[trigger](SESSION)
      void look.finally(() => { if (!--looks) write({ busy: false }) })
    },
    // `/clear` ends the conversation, but the same process goes on with the next one.
    forget() {
      sidecar.forget(SESSION)
      seen.clear()
      delivered = []
    },
  }
  // The conversation can be older than the plugin, and a reload can cut a look off.
  follower.live.look("turnStopped")
}
