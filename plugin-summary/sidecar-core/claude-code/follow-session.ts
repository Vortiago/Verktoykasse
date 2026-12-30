// canonical source: sidecar-core/claude-code/follow-session.ts@854d48e sha256:9b60587258ae1d2b8be5136a9bda74cfa9c494b89d91f6cbc62adfe2fab25e77 - @generated vendored copy, do not edit here
// Connects a job to one Claude Code session. A plugin says what to read and where its view is kept.
// The hooks, the model calls, the retries and the reminders stay in here.
import type { EngineInterface, On } from "claude-code"
import { createPace } from "../pace.js"
import { runRequest } from "../request.ts"
import { createSidecar, type Host, type Job, type Message } from "../sidecar.js"
import { readRow, sinceCompaction, type Reading, type Row } from "./transcript.ts"

/** What a plugin keeps in `$.state` and draws from. */
export interface View<Data> {
  data: Data
  /** The last message the job has read, with all messages before it. */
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
  /** A request from the card can already be waiting for the main agent. */
  hasPendingPrompt?(): boolean
  onForget?(): void
  /**
   * For a sidecar that only shows something. A look starts at the end of a turn, at most once in this
   * time, less often while the person is away, and only if they saw the card since the last look.
   * The card must call `drawn`.
   */
  intervalMs?: number
  readTool: Reading["readTool"]
}

export interface Follower<Data> {
  parts: Parts<Data>
  /** Reads the conversation again, on the person's request. */
  refresh(): void
  /** The card is on the screen. */
  drawn(): void
  /** Undefined until a session is attached, and in a run without a person. */
  live?: Live
}

interface Live {
  refresh(): void
  drawn(): void
  personSpoke(): void
  /** `prompt` is the row that started the turn. */
  turnStarted(prompt?: string): void
  turnEnded(isAnswer: boolean): void
  keepBeforeCompaction(): Promise<void>
  /** A message that arrives during a turn reaches the model, but never becomes a row. */
  deliver(message: Message): void
  waitsForOthers: boolean
  forget(): void
  rewound(): void
}

const SESSION = "session"
const MAX_ROWS = 4_096
const MAX_REPLY_TOKENS = 8_192
/** Who can speak for the person. A notification or another session can also send text during a turn. */
const PERSON: readonly string[] = ["composer", "bridge", "slack-ping"]

export function createFollower<Data>(parts: Parts<Data>): Follower<Data> {
  const follower: Follower<Data> = { parts, refresh: () => follower.live?.refresh(), drawn: () => follower.live?.drawn() }
  return follower
}

/** Call it once in `register`. Nothing runs until `attachSession`. */
export function followSession<Data>(on: On, follower: Follower<Data>) {
  /** Sent during the turn, and not yet delivered to the model. */
  let queued: { kind: string, text: string }[] = []
  /** The row that starts the next turn. */
  let prompt: string | undefined

  on("prompt.submit", (_, e, next) => {
    if (e.turnId && e.origin.kind !== "plugin") queued.push({ kind: e.origin.kind, text: e.text })
    return next(e)
  })
  on("session.append", { door: ["prompt", "command", "delivery"] }, async (_, e, next) => {
    const appended = await next(e)
    if (e.agentId) return appended
    const { kind } = e.origin
    if (PERSON.includes(kind)) follower.live?.personSpoke()
    const content = queued.length ? JSON.stringify(e.message.content) : ""
    const included = queued.filter(one => one.kind === kind && content.includes(JSON.stringify(one.text).slice(1, -1)))
    queued = queued.filter(one => !included.includes(one))
    if (e.door !== "delivery") prompt = e.uuid
    else if (included.length) {
      const text = included.map(one => one.text).join("\n\n")
      follower.live?.deliver({ id: e.uuid, role: PERSON.includes(kind) ? "user" : "notice", text, isComplete: true })
    }
    return appended
  })
  on("turn.start", (_, e, next) => {
    if (!e.agentId) {
      follower.live?.turnStarted(prompt)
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
    if (!e.agentId) follower.live?.turnEnded(e.reason === "answer")
    return next(e)
  })
  on("session.compact", async (_, e, next) => {
    if (!e.agentId) await follower.live?.keepBeforeCompaction()
    return next(e)
  })
  // A rewind puts back an older view without ending the session.
  on("session.load", async (_, e, next) => {
    const loaded = await next(e)
    if (loaded.id) follower.live?.rewound()
    return loaded
  })
  on("session.end", (_, e, next) => {
    follower.live?.forget()
    return next(e)
  })
}

/** Call it in `session.start`, which also runs again after a reload. */
export function attachSession<Data>($: EngineInterface, follower: Follower<Data>, start: { isInteractive: boolean }, saved: Saved<Data>) {
  if (!start.isInteractive) return
  const { self, job, model, effort, timeout, retryDelaysMs, intervalMs, readTool } = follower.parts
  const seen = new Set<string>()
  let delivered: { after: string | undefined, message: Message }[] = []
  /** Every message of the last read, in order. */
  let messageIDs: string[] = []
  let view: View<Data> | null = null
  let written: Promise<unknown> = Promise.resolve()
  let isRunning = false
  let looks = 0
  let refreshing = false
  let spokeAt: number | undefined
  let isDrawn = false
  let waitsForCard = false
  const requestFailed = `The ${model} request failed: `

  function write(change: Partial<View<Data>>) {
    written = written.then(() => saved.update(old => ({ ...(old ?? { data: job.emptyData(), busy: false }), ...change })))
      .catch(() => {})
  }

  async function readRows(last = MAX_ROWS) {
    const rows = await $.session.messages({ last })
    return Array.isArray(rows) ? rows as readonly Row[] : []
  }

  /** The last message before the first unread one. A message that arrived during a turn is gone after a reload. */
  function cursor() {
    const firstUnread = messageIDs.findIndex(id => !seen.has(id))
    return messageIDs.slice(0, firstUnread === -1 ? undefined : firstUnread)
      .findLast(id => !delivered.some(({ message }) => message.id === id))
  }

  function look(start: () => Promise<void>) {
    if (!looks++) write({ busy: true })
    void start().finally(() => { if (!--looks) write({ busy: false }) })
  }

  function lookIfSeen() {
    // The end of the turn asks again.
    if (isRunning) return
    waitsForCard = !isDrawn
    if (!isDrawn) return
    // A look changes the view, so a card on the screen is drawn again.
    isDrawn = false
    look(() => sidecar.turnStopped(SESSION))
  }

  async function readConversation() {
    await written
    const rows = await readRows()
    return { rows, savedView: await saved.load() }
  }

  const host: Host = {
    async readMessages(_session: string, signal?: AbortSignal) {
      const { rows, savedView } = await (signal ? runRequest(signal, readConversation) : readConversation())
      view = savedView
      const messages = sinceCompaction(rows).flatMap(row => [
        ...readRow(row, { self, isRunning, readTool }),
        ...delivered.filter(({ after }) => after === row.uuid).map(({ message }) => message),
      ])
      messageIDs = messages.map(({ id }) => id)
      // Read before a reload. A cursor that is gone means nothing was.
      for (const id of messageIDs.slice(0, messageIDs.indexOf(view?.cursor ?? "") + 1)) seen.add(id)
      return messages
    },
    load: () => ({ seen: [...seen], data: view ? view.data : job.emptyData() }),
    save(_session, state) {
      for (const id of state.seen) seen.add(id)
      const checkedAt = Date.now()
      const isSame = view !== null && JSON.stringify(view.data) === JSON.stringify(state.data)
      write({
        data: state.data, cursor: cursor() ?? view?.cursor, checkedAt, problem: undefined,
        updatedAt: isSame && view?.updatedAt ? view.updatedAt : checkedAt,
      })
      delivered = delivered.filter(({ message }) => !seen.has(message.id))
    },
    async generate(prompt, signal) {
      pace?.modelCalled(SESSION)
      const reply = await runRequest(signal, () => $.model.complete({
        model, effort, prompt, maxTokens: MAX_REPLY_TOKENS, timeoutMs: timeout.ms,
      }, { signal }))
      if (!reply.isAnswered) throw new Error(requestFailed + reply.reason)
      return reply.text
    },
    log(_session, entry) {
      if (!("problem" in entry)) return
      const problem = String(entry.problem)
      // Another error can quote the reply.
      const isReadable = problem === timeout.problem || problem.startsWith(requestFailed)
      write({ problem: isReadable ? problem : `The ${model} reply was not usable.` })
    },
    sleep: (ms, signal) => $.clock.sleep(ms, { signal }).catch(() => {}),
    canRemind: async () => !follower.live?.waitsForOthers && !follower.parts.hasPendingPrompt?.(),
    async remind(_session, text) {
      await $.prompt.submit({ text })
      return true
    },
  }
  const sidecar = createSidecar({ job, host, retryDelaysMs, timeout })
  const pace = intervalMs === undefined ? undefined : createPace({
    intervalMs,
    checkedAt: async () => {
      await written
      return (await saved.load())?.checkedAt
    },
    sleep: ms => $.clock.sleep(ms),
  })

  follower.live = {
    waitsForOthers: false,
    refresh() {
      if (refreshing) return
      refreshing = true
      look(() => sidecar.refresh(SESSION).finally(() => { refreshing = false }))
    },
    drawn() {
      isDrawn = true
      if (!waitsForCard) return
      waitsForCard = false
      void pace?.whenDue(SESSION, lookIfSeen, spokeAt)
    },
    personSpoke() { spokeAt = Date.now() },
    turnStarted(prompt) {
      isRunning = true
      sidecar.turnStarted(SESSION)
      // A turn that starts drops the looks before it, so the look at its prompt comes after.
      if (prompt && !pace) look(() => sidecar.promptDelivered(SESSION, prompt))
    },
    turnEnded(isAnswer) {
      isRunning = false
      if (pace) void pace.whenDue(SESSION, lookIfSeen, spokeAt)
      else look(() => isAnswer ? sidecar.turnEnded(SESSION) : sidecar.turnStopped(SESSION))
    },
    keepBeforeCompaction: () => sidecar.beforeCompaction(SESSION).catch(() => {}),
    deliver(message) {
      void readRows(1).then(rows => {
        delivered.push({ after: rows.at(-1)?.uuid, message })
        if (!pace) look(() => sidecar.promptDelivered(SESSION, message.id))
      })
    },
    // The same process goes on with another conversation, or with an earlier point of this one.
    forget() {
      sidecar.forget(SESSION)
      pace?.forget(SESSION)
      follower.parts.onForget?.()
      seen.clear()
      delivered = []
      messageIDs = []
      view = null
    },
    rewound() {
      this.forget()
      // The older view can come from the middle of a look.
      if (!looks) write({ busy: false })
    },
  }
  // The conversation can be older than the plugin, and a reload can cut a look off.
  if (pace) waitsForCard = true
  else look(() => sidecar.turnStopped(SESSION))
}
