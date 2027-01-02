// A worker prompt is attributed only through an admission recorded on the host.
import type { SessionMessageInfo } from "@opencode/client"
import { opendir } from "node:fs/promises"
import { join } from "node:path"
import { recordFile, sameBinding, state, type Binding } from "../background/records.ts"
import type { Message } from "../background/worker.ts"
import type { Target } from "../threads.ts"
import type { CardView } from "./state.ts"
import { displayText, isShellCompletion, messageText } from "./history.ts"

type Admission = {
  kind: "Assignment" | "Recorded assignment" | "Follow-up"
  text: string
  at: number
  promptID?: string
  requestID?: string
  truncated?: boolean
}

const messageID = /^msg_[A-Za-z0-9]+$/
const requestID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

function json(value: string | undefined) {
  try { return value ? JSON.parse(value) : undefined } catch { return undefined }
}

function matches(result: unknown, target: Target): result is Record<string, unknown> {
  return !!result && typeof result === "object" &&
    (result as Target).worker === target.worker && (result as Target).session === target.session
}

export function coordinatorAdmissions(messages: readonly SessionMessageInfo[], target: Target): Admission[] {
  const admissions: Admission[] = []
  let assignment = false
  for (const message of messages.toReversed()) {
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "completed" ||
          (part.name !== "spawn_thread" && part.name !== "send_thread")) continue
      const output = part.state.content.find(item => item.type === "text")
      const result: unknown = json(output?.text)
      if (!matches(result, target)) continue
      const input = part.state.input
      const at = part.time.completed ?? message.time.created
      if (part.name === "spawn_thread") {
        // A retry locates an existing worker; it doesn't establish who sent its first prompt.
        const original = result.reused === false || result.reused === undefined
        if (!assignment && result.accepted === true && original && typeof input.task === "string" &&
            typeof result.requestID === "string" && result.requestID === input.requestID && requestID.test(result.requestID)) {
          assignment = true
          admissions.push({ kind: "Assignment", text: input.task, at, requestID: result.requestID })
        }
      } else if (matches(input, target) && typeof input.text === "string" &&
                 typeof result.promptID === "string" && messageID.test(result.promptID)) {
        admissions.push({ kind: "Follow-up", text: input.text, at, promptID: result.promptID })
      }
    }
  }
  return admissions
}

export async function linkAssignment(thread: Binding, admissions: Admission[]) {
  const initial = admissions.find(item => item.kind === "Assignment")
  const directory = join(state, "tasks", thread.owner)
  async function readReceipt(name: string) {
    const receipt: unknown = json(await recordFile(directory, name).catch(() => undefined))
    if (matches(receipt, thread) && typeof receipt.task === "string" &&
        typeof receipt.promptID === "string" && messageID.test(receipt.promptID)) {
      return { text: receipt.task, promptID: receipt.promptID }
    }
  }
  if (initial?.requestID) {
    const receipt = await readReceipt(`${initial.requestID}.json`)
    if (receipt?.text === initial.text) initial.promptID = receipt.promptID
    return
  }
  // Older assignments can outlive the Coordinator's visible tool history.
  const entries = await opendir(directory).catch(() => undefined)
  if (!entries) return
  let checked = 0
  for await (const entry of entries) {
    if (++checked > 64) return true
    if (!entry.isFile() || !entry.name.endsWith(".json") || !requestID.test(entry.name.slice(0, -5))) continue
    const receipt = await readReceipt(entry.name)
    if (receipt) {
      admissions.unshift({ kind: "Recorded assignment", at: 0, ...receipt })
      return
    }
  }
}

export async function recordedAdmissions(thread: Binding) {
  try {
    const raw = await recordFile(join(state, thread.worker), "exchange.json")
    if (raw === undefined) return { entries: [], older: false, incomplete: false }
    const saved = json(raw)
    if (!saved || !sameBinding(saved.binding, thread) || !Array.isArray(saved.followUps) || saved.followUps.length > 32) {
      throw new Error("Invalid exchange record")
    }
    const assignment = saved.assignment as Admission | undefined
    const entries: Admission[] = assignment ? [assignment, ...saved.followUps] : saved.followUps
    if (!entries.every(entry => typeof entry?.text === "string" && Number.isFinite(entry.at) &&
      typeof entry.promptID === "string" && messageID.test(entry.promptID) &&
      ["Assignment", "Recorded assignment", "Follow-up"].includes(entry.kind))) throw new Error("Invalid exchange entry")
    return { entries, older: saved.truncated === true, incomplete: false }
  } catch {
    return { entries: [], older: false, incomplete: true }
  }
}

type OwnerPage = { data: SessionMessageInfo[], cursor?: { next?: string | null } }
export function legacyAdmissions(list: (owner: string, cursor: string | undefined, signal: AbortSignal) => Promise<OwnerPage>) {
  let binding: Binding | undefined
  let entries: Admission[] = []
  let cursor: string | undefined
  let pages = 0
  let done = false
  let assignmentKey: string | undefined
  let assignment: Admission | undefined
  let receiptLimit = false
  return async (thread: Binding, signal: AbortSignal) => {
    if (!sameBinding(binding, thread)) {
      binding = thread
      entries = []
      cursor = undefined
      pages = 0
      done = false
      assignmentKey = undefined
      assignment = undefined
      receiptLimit = false
    }
    let incomplete = false
    // Search at most 144 assistant records per opening; only retain the
    // selected thread's admissions. A failed page can be retried in place.
    while (!done && pages < 6) {
      const page = await list(thread.owner, cursor, signal).catch(() => undefined)
      const next = page?.cursor?.next || undefined
      if (!page || (next && next === cursor)) { incomplete = true; break }
      entries = [...coordinatorAdmissions(page.data, thread), ...entries]
      cursor = next
      pages++
      done = !cursor
    }
    const initial = entries.find(entry => entry.kind === "Assignment")
    const key = initial?.requestID ?? ""
    if (assignmentKey !== key) {
      const candidates = initial ? [{ ...initial }] : []
      receiptLimit = (await linkAssignment(thread, candidates)) === true
      assignment = candidates[0]
      assignmentKey = key
    }
    return { entries: [...(assignment ? [assignment] : []), ...entries.filter(entry => entry.kind === "Follow-up")],
      older: receiptLimit || pages === 6 && !done, incomplete }
  }
}

export type ExchangeRow = { label: string, text: string, at: number, reply?: true }

export function keepLatestReply(rows: ExchangeRow[], previous: readonly ExchangeRow[]) {
  const last = previous.findLast(row => row.reply)
  if (!last || rows.some(row => row.reply && row.at >= last.at)) return rows
  return [...rows, last].sort((a, b) => a.at - b.at)
}

export function exchangeRows(admissions: readonly Admission[], messages: readonly Message[], cards: readonly CardView[],
  users: readonly Message[] = [], prefix?: Message) {
  const inputs = new Map<string, Admission>()
  const observed = new Map([...messages.filter(message => message.type === "user"), ...users]
    .map(message => [message.id, message.time.created]))
  const rows: ExchangeRow[] = []
  for (const { kind, text, promptID, at, truncated } of admissions) {
    if (promptID && inputs.has(promptID)) continue
    const fromReceiptOnly = kind === "Recorded assignment"
    const label = fromReceiptOnly ? "Assigned to Thread · Sender unverified" : `Coordinator → Thread · ${kind}`
    const row = { label, text: truncated ? `${text}…` : text, at: (promptID ? observed.get(promptID) : undefined) ?? at }
    rows.push(row)
    if (promptID) inputs.set(promptID, { kind, text, at, promptID, truncated })
  }
  const answers = new Map<string, { text: string[], recipient: "Coordinator" | "You", at: number }>()
  for (const card of cards) {
    if (!card.answer) continue
    const { promptID, option, author } = card.answer
    const at = observed.get(promptID)
    if (at === undefined) continue
    const answer = answers.get(promptID) ?? { text: [], recipient: author === "coordinator" ? "Coordinator" : "You", at }
    answer.text.push(`${card.text} → ${option}`)
    answers.set(promptID, answer)
  }
  for (const answer of answers.values()) {
    rows.push({ label: `${answer.recipient} → Thread · Answer`, text: answer.text.join("\n"), at: answer.at })
  }
  let recipient: "Coordinator" | "Assignment" | "You" | undefined
  let reply = ""
  const timeline = messages.toReversed()
  if (prefix) timeline.unshift(prefix)
  for (const message of timeline) {
    if (message.type === "user") {
      const answer = answers.get(message.id)
      const admitted = inputs.get(message.id)
      const matchesText = admitted && (admitted.truncated ? message.text?.startsWith(admitted.text) : message.text === admitted.text)
      recipient = answer?.recipient ?? (matchesText ? admitted.kind === "Recorded assignment" ? "Assignment" : "Coordinator" : undefined)
      reply = ""
    } else if (message.type === "assistant" && recipient) {
      const text = messageText(message)
      if (text.trim()) reply = text
    } else if (message.type === "synthetic") {
      if (!isShellCompletion(message)) recipient = undefined
    } else if (message.type === "idle") {
      if (recipient && message.outcome === "succeeded" && reply) {
        const label = recipient === "Assignment" ? "Thread · Assignment reply" : `Thread → ${recipient} · Reply`
        rows.push({ label, text: reply, at: message.time.created, reply: true })
      }
      recipient = undefined
    }
  }
  return rows.sort((a, b) => a.at - b.at)
    .map(row => ({ ...row, text: displayText(row.text) })).filter(row => row.text)
}
