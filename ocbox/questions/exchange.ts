// A worker prompt is attributed only through an admission recorded on the host.
import type { SessionMessageInfo } from "@opencode/client"
import { opendir } from "node:fs/promises"
import { join } from "node:path"
import { recordFile, state, type Binding } from "../background/records.ts"
import type { Message } from "../background/worker.ts"
import type { Target } from "../threads.ts"
import type { CardView } from "./state.ts"

type Admission = {
  kind: "Assignment" | "Recorded assignment" | "Follow-up"
  text: string
  at: number
  promptID?: string
  requestID?: string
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
        if (!assignment && result.accepted === true && typeof input.task === "string" &&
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
    if (++checked > 64) break
    if (!entry.isFile() || !entry.name.endsWith(".json") || !requestID.test(entry.name.slice(0, -5))) continue
    const receipt = await readReceipt(entry.name)
    if (receipt) {
      admissions.unshift({ kind: "Recorded assignment", at: 0, ...receipt })
      return
    }
  }
}

function visibleText(text: string) {
  const clean = text.replace(/[\p{Cc}\p{Cf}]/gu, char => "\n\t".includes(char) ? char : "").trim()
  return clean.length > 1600 ? `${clean.slice(0, 1600)}…` : clean
}

export type ExchangeRow = { label: string, text: string, at: number }

export function exchangeRows(admissions: readonly Admission[], messages: readonly Message[], cards: readonly CardView[]) {
  const inputs = new Map<string, "Coordinator" | "Assignment">()
  const observed = new Map(messages.filter(message => message.type === "user").map(message => [message.id, message.time.created]))
  const rows: ExchangeRow[] = []
  for (const { kind, text, promptID, at } of admissions) {
    if (promptID && inputs.has(promptID)) continue
    const fromReceiptOnly = kind === "Recorded assignment"
    const label = fromReceiptOnly ? "Assigned to Thread · Sender unverified" : `Coordinator → Thread · ${kind}`
    const row = { label, text, at: (promptID ? observed.get(promptID) : undefined) ?? at }
    rows.push(row)
    if (promptID) inputs.set(promptID, fromReceiptOnly ? "Assignment" : "Coordinator")
  }
  const answers = new Map<string, { text: string[], recipient: "Coordinator" | "You" }>()
  for (const card of cards) {
    if (!card.answer) continue
    const { promptID, option, author } = card.answer
    if (!observed.has(promptID)) continue
    const answer = answers.get(promptID) ?? { text: [], recipient: author === "coordinator" ? "Coordinator" : "You" }
    answer.text.push(`${card.text} → ${option}`)
    answers.set(promptID, answer)
  }
  let recipient: "Coordinator" | "Assignment" | "You" | undefined
  let reply = ""
  for (const message of messages.toReversed()) {
    if (message.type === "user") {
      const answer = answers.get(message.id)
      if (answer) rows.push({ label: `${answer.recipient} → Thread · Answer`, text: answer.text.join("\n"), at: message.time.created })
      recipient = answer?.recipient ?? inputs.get(message.id)
      reply = ""
    } else if (message.type === "assistant" && recipient) {
      reply = message.content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? ""
    } else if (message.type === "idle") {
      if (recipient && message.outcome === "succeeded" && reply) {
        const label = recipient === "Assignment" ? "Thread · Assignment reply" : `Thread → ${recipient} · Reply`
        rows.push({ label, text: reply, at: message.time.created })
      }
      recipient = undefined
    }
  }
  return rows.sort((a, b) => a.at - b.at)
    .map(row => ({ ...row, text: visibleText(row.text) })).filter(row => row.text)
}
