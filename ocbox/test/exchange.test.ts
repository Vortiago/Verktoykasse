import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import type { Message } from "../background/worker.ts"
import { coordinatorAdmissions, exchangeRows } from "../questions/exchange.ts"
import type { CardView } from "../questions/state.ts"

const target = { worker: "ocbox-12345678", session: "ses_fixture" }
const at = (created: number) => ({ created })
const tool = (name: string, input: object, result: object, completed: number) => ({
  type: "tool", name, time: { created: completed - 1, completed },
  state: { status: "completed", input, content: [{ type: "text", text: JSON.stringify(result) }] },
})

test("exchange uses only completed native tool receipts for this worker and its original session", () => {
  const messages = [{ type: "assistant", time: at(1), content: [
    tool("spawn_thread", { task: "Read the guide", requestID: "start" }, { ...target, accepted: true, requestID: "start" }, 3),
    tool("send_thread", { ...target, text: "Recheck the guide" }, { ...target, promptID: "msg_followup" }, 9),
    tool("send_thread", { ...target, session: "ses_other", text: "WRONG SESSION" }, { ...target, promptID: "msg_other" }, 10),
    tool("read", {}, { secret: "TOOL NOISE" }, 11),
  ] }] as unknown as SessionMessageInfo[]
  assert.deepEqual(coordinatorAdmissions(messages, target), [
    { kind: "Assignment", at: 3, text: "Read the guide", requestID: "start" },
    { kind: "Follow-up", at: 9, text: "Recheck the guide", promptID: "msg_followup" },
  ])
})

test("exchange shows verified inputs and completed worker replies in order without direct human chat or reasoning", () => {
  const messages: Message[] = [
    { type: "user", id: "msg_initial", text: "Read", time: at(1) },
    { type: "assistant", id: "msg_check", time: at(2), content: [
      { type: "tool", text: "TOOL NOISE" }, { type: "reasoning", text: "PRIVATE REASONING" }, { type: "text", text: "Read it" },
    ] },
    { type: "idle", id: "msg_done", time: at(3), outcome: "succeeded" },
    { type: "user", id: "msg_direct", time: at(4), text: "HUMAN DIRECT", metadata: { source: "ocfleet.coordinator-answer" } },
    { type: "assistant", id: "msg_directReply", time: at(5), content: [{ type: "text", text: "DIRECT REPLY" }] },
    { type: "idle", id: "msg_otherIdle", time: at(6), outcome: "succeeded" },
    { type: "user", id: "msg_card", time: at(7), text: "Includes unclassified direct input" },
    { type: "assistant", id: "msg_cardReply", time: at(8), content: [{ type: "text", text: "Checked" }] },
    { type: "idle", id: "msg_cardIdle", time: at(9), outcome: "succeeded" },
    { type: "user", id: "msg_followup", time: at(10), text: "Recheck" },
    { type: "assistant", id: "msg_pending", time: at(11), content: [{ type: "text", text: "UNFINISHED" }] },
  ]
  const cards = [
    { text: "Which guide?", answer: { author: "user", promptID: "msg_card", option: "Offline" } },
    { text: "No delivery", answer: { author: "coordinator", promptID: "msg_undelivered", option: "Unconfirmed" } },
  ] as CardView[]
  assert.deepEqual(exchangeRows([
    { kind: "Assignment", at: 2, text: "Read", promptID: "msg_initial" },
    { kind: "Follow-up", at: 12, text: "Recheck", promptID: "msg_followup" },
  ], messages.toReversed(), cards).map(({ label, text }) => [label, text]), [
    ["Coordinator → Thread · Assignment", "Read"],
    ["Thread → Coordinator · Reply", "Read it"],
    ["You → Thread · Answer", "Which guide? → Offline"],
    ["Thread → You · Reply", "Checked"],
    ["Coordinator → Thread · Follow-up", "Recheck"],
  ])
})
