import assert from "node:assert/strict"
import { test } from "node:test"
import type { SessionMessageInfo } from "@opencode/client"
import type { Message } from "../background/worker.ts"
import { coordinatorAdmissions, exchangeRows, keepLatestReply, legacyAdmissions } from "../questions/exchange.ts"
import { conversationRows, readDisplayHistory } from "../questions/history.ts"
import type { CardView } from "../questions/state.ts"

const target = { worker: "ocbox-12345678", session: "ses_fixture" }
const at = (created: number) => ({ created })
const tool = (name: string, input: object, result: object, completed: number) => ({
  type: "tool", name, time: { created: completed - 1, completed },
  state: { status: "completed", input, content: [{ type: "text", text: JSON.stringify(result) }] },
})
const shellDone = (created: number): Message => ({
  id: `msg_shell${created}`, type: "synthetic", text: "RAW_SHELL_OUTPUT", time: at(created),
  metadata: { source: "shell", shellID: `sh_${created}`, state: "completed" },
})

test("Conversation shows review evidence as neutral input even if a saved author shares its ID", () => {
  const review: Message = { id: "msg_review", type: "user", time: at(1), text: "Check the review evidence.",
    metadata: { source: "ocfleet.pr-review" } }
  for (const author of ["user", "coordinator"] as const) {
    const answer: CardView = { id: "card_fixture", state: "answered", text: "Which format?", options: ["JSON", "CSV"],
      openedAt: 0, needsUser: false, answer: { option: "JSON", author, at: 1, promptID: review.id } }
    assert.deepEqual(conversationRows([review], [review], [answer]).rows,
      [{ id: review.id, role: "Input", text: review.text }])
  }
})

test("legacy sends behind 90 assistant steps survive a failed page and refresh without polling completed scans", async () => {
  const owner = "ses_historyFixture"
  const binding = { ...target, owner, container: "a".repeat(64) }
  const noise = (created: number) => ({ type: "assistant", time: at(created), content: [tool("read", {}, {}, created)] })
  const rows = Array.from({ length: 120 }, (_, index) => noise(200 - index))
  for (let index = 90; index < 96; index++) {
    rows[index].content = [tool("send_thread", { ...target, text: `Verified ${index}` }, { ...target, promptID: `msg_${index}` }, 200 - index)]
  }
  let fail = true
  const pages: (string | undefined)[] = []
  const load = legacyAdmissions(async (sessionID, cursor) => {
    pages.push(cursor)
    if (sessionID !== owner) return { data: [] }
    const offset = Number(cursor ?? "0")
    if (offset === 24 && fail) { fail = false; throw new Error("fixture unavailable") }
    return { data: rows.slice(offset, offset + 24) as unknown as SessionMessageInfo[],
      cursor: { next: offset + 24 < rows.length ? String(offset + 24) : null } }
  })
  const signal = new AbortController().signal
  const partial = await load(binding, signal)
  assert.equal(partial.incomplete, true)
  assert.deepEqual(partial.entries, [])
  const recovered = await load(binding, signal)
  assert.equal(recovered.incomplete, false)
  assert.deepEqual(recovered.entries.map(entry => entry.text), Array.from({ length: 6 }, (_, index) => `Verified ${95 - index}`))
  assert.deepEqual(pages, [undefined, "24", "24", "48", "72", "96"])
  assert.deepEqual(await load(binding, signal), recovered)
  assert.equal(pages.length, 6)
  assert.deepEqual((await load({ ...binding, owner: "ses_unrelated" }, signal)).entries, [])
  assert.deepEqual((await load({ ...binding, session: "ses_replaced" }, signal)).entries, [])
})

test("filtered turn boundaries link a long completed reply and Conversation keeps recent human text", async () => {
  const assignment: Message = { id: "msg_assignment", type: "user", text: "Initial prompt", time: at(1) }
  const raw: Message[] = [
    assignment,
    ...Array.from({ length: 340 }, (_, index) => ({
      id: `msg_noise${index}`, type: "assistant", time: at(index + 2),
      content: [{ type: "tool", text: "RAW_TOOL_OUTPUT" }, { type: "reasoning", text: "PRIVATE_REASONING" }],
    })),
    shellDone(342),
    { id: "msg_completed", type: "assistant", time: at(345), content: [{ type: "text", text: "Last completed reply" }] },
    { id: "msg_cleanup", type: "assistant", time: at(346), content: [{ type: "tool", text: "RAW_TOOL_OUTPUT" }] },
    { id: "msg_success", type: "idle", time: at(347), outcome: "succeeded" },
    { id: "msg_direct", type: "user", time: at(348), text: "Human input", metadata: { source: "ocfleet.coordinator-answer" } },
    { id: "msg_failed", type: "idle", time: at(349), outcome: "failed" },
    ...Array.from({ length: 21 }, (_, index) => ({
      id: `msg_laterNoise${index}`, type: "assistant", time: at(350 + index), content: [{ type: "tool", text: "RAW_TOOL_OUTPUT" }],
    })),
  ].reverse()
  let failed = false
  const worker = {
    messages: raw.slice(0, 64), history: { next: "64", mixed: true, limit: 64 },
    async readMessages(query: URLSearchParams) {
      const type = query.get("type")
      if (failed && type === "user") throw new Error("typed page unavailable")
      const offset = Number(query.get("cursor") ?? "0")
      const messages = type ? raw.filter(message => message.type === type) : raw
      return { data: messages.slice(offset, offset + 64), cursor: { next: offset + 64 < messages.length ? String(offset + 64) : null } }
    },
  } as unknown as Parameters<typeof readDisplayHistory>[0]
  const signal = new AbortController().signal
  const render = async () => {
    const view = await readDisplayHistory(worker, signal, true)
    const rows = exchangeRows([{ kind: "Assignment", at: 1, text: "Initial prompt", promptID: assignment.id }],
      view.messages, [], view.users, view.prefix)
    return { rows, view }
  }
  failed = true
  const partial = await render()
  assert.equal(partial.view.incomplete, true)
  assert.deepEqual(partial.rows.map(row => row.text), ["Initial prompt"])
  failed = false
  const full = await render()
  assert.equal(full.view.older, true)
  assert.deepEqual(full.rows.map(row => row.text), ["Initial prompt", "Last completed reply"])
  assert.deepEqual(keepLatestReply(partial.rows, full.rows), full.rows)
  assert.deepEqual(exchangeRows([{ kind: "Assignment", at: 1, text: "Different prompt", promptID: assignment.id }],
    full.view.messages, [], full.view.users, full.view.prefix).map(row => row.text), ["Different prompt"])
  const conversation = await readDisplayHistory(worker, signal)
  assert.equal(conversation.messages.length, 4 * 64)
  assert.deepEqual(conversationRows(conversation.messages, conversation.users, []).rows.map(row => [row.role, row.text]),
    [["Input", "Initial prompt"], ["Thread", "Last completed reply"], ["Input", "Human input"]])
  assert.ok(conversationRows([{ ...assignment, text: "x".repeat(2000) }], [], []).rows[0].text.endsWith("…"))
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

test("a reused spawn cannot attribute a recorded assignment or its reply to Coordinator", () => {
  const input = { task: "Read the guide", requestID: "start" }
  const result = { ...target, accepted: true, requestID: "start" }
  const retry = { type: "assistant", time: at(10), content: [
    tool("spawn_thread", input, { ...result, reused: true }, 10),
  ] }
  const original = { type: "assistant", time: at(1), content: [
    tool("spawn_thread", input, { ...result, reused: false }, 1),
  ] }
  const admissions = coordinatorAdmissions([retry] as unknown as SessionMessageInfo[], target)
  assert.deepEqual(admissions, [])
  const workerHistory: Message[] = [
    { id: "msg_end", type: "idle", time: at(4), outcome: "succeeded" },
    { id: "msg_reply", type: "assistant", time: at(3), content: [{ type: "text", text: "Read it" }] },
    { id: "msg_start", type: "user", time: at(2), text: input.task },
  ]
  assert.deepEqual(exchangeRows([
    ...admissions, { kind: "Recorded assignment", at: 0, text: input.task, promptID: "msg_start" },
  ], workerHistory, []).map(row => row.label), ["Assigned to Thread · Sender unverified", "Thread · Assignment reply"])
  const withOriginal = coordinatorAdmissions([retry, original] as unknown as SessionMessageInfo[], target)
  assert.deepEqual(withOriginal, [{ kind: "Assignment", text: input.task, at: 1, requestID: input.requestID }])
})

test("a recent direct turn cannot stop the bounded scan before older linked replies", async () => {
  let time = 0
  function turn(promptID: string, text: string, reply: string, tools: number, outcome = "succeeded"): Message[] {
    return [
      { id: promptID, type: "user", text, time: at(++time) },
      ...Array.from({ length: tools }, () => ({
        id: `msg_${++time}`, type: "assistant", time: at(time), content: [{ type: "tool", text: "Tool traffic" }],
      })),
      { id: `msg_${++time}`, type: "assistant", time: at(time), content: [{ type: "text", text: reply }] },
      { id: `msg_${++time}`, type: "idle", time: at(time), outcome },
    ]
  }
  const raw = [
    ...turn("msg_assignment", "Assignment", "Assignment reply", 0),
    ...turn("msg_firstNote", "First note", "Direct reply", 0),
    ...turn("msg_followup", "Follow-up", "Follow-up reply", 48),
    ...turn("msg_failedPrompt", "Try again", "Failed reply", 0, "failed"),
    ...turn("msg_latestNote", "Latest note", "Latest direct reply", 75),
  ].reverse()
  const fetched: string[] = []
  const worker = {
    messages: raw.slice(0, 64), history: { next: "64", mixed: true, limit: 64 },
    async readMessages(query: URLSearchParams) {
      const cursor = query.get("cursor")
      if (cursor) fetched.push(cursor)
      const offset = Number(cursor ?? 0)
      const limit = Number(query.get("limit"))
      const type = query.get("type")
      const rows = type ? raw.filter(row => row.type === type) : raw
      const end = offset + limit
      return { data: rows.slice(offset, end), cursor: { next: end < rows.length ? String(end) : null } }
    },
  } as unknown as Parameters<typeof readDisplayHistory>[0]
  const view = await readDisplayHistory(worker, new AbortController().signal, true)
  assert.deepEqual(fetched, ["64", "128"])
  assert.deepEqual(exchangeRows([
    { kind: "Assignment", text: "Assignment", promptID: "msg_assignment", at: 1 },
    { kind: "Follow-up", text: "Follow-up", promptID: "msg_followup", at: 2 },
    { kind: "Follow-up", text: "Try again", promptID: "msg_failedPrompt", at: 3 },
  ], view.messages, [], view.users, view.prefix).map(row => row.text),
  ["Assignment", "Assignment reply", "Follow-up", "Follow-up reply", "Try again"])
  assert.ok(conversationRows(view.messages, view.users, []).rows.some(row => row.text === "Latest note" && row.role === "Input"))
})

test("a filtered user page can confirm a card answer without inventing a linked reply", () => {
  const cards = [{
    text: "Which guide?", answer: { author: "user", promptID: "msg_card", option: "Offline" },
  }] as CardView[]
  const filtered: Message[] = [{ id: "msg_card", type: "user", time: at(1), text: "Offline" }]
  const mixed: Message[] = [
    { id: "msg_end", type: "idle", time: at(3), outcome: "succeeded" },
    { id: "msg_text", type: "assistant", time: at(2), content: [{ type: "text", text: "Unlinked reply" }] },
  ]
  assert.deepEqual(exchangeRows([], mixed, cards, filtered), [
    { label: "You → Thread · Answer", text: "Which guide? → Offline", at: 1 },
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
    { type: "synthetic", id: "msg_interrupt", time: at(11), metadata: { source: "shell" }, text: "Unrelated synthetic input" },
    { type: "assistant", id: "msg_unrelated", time: at(12), content: [{ type: "text", text: "UNRELATED" }] },
    { type: "idle", id: "msg_end", time: at(13), outcome: "succeeded" },
    shellDone(14),
    { type: "assistant", id: "msg_shellReply", time: at(15), content: [{ type: "text", text: "INDEPENDENT SHELL TURN" }] },
    { type: "idle", id: "msg_shellIdle", time: at(16), outcome: "succeeded" },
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
