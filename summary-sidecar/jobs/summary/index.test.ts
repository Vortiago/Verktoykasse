import assert from "node:assert/strict"
import { test } from "node:test"
import type { Look } from "../../core/sidecar.js"
import { summaryJob, type Summary } from "./index.ts"

const look: Look = {
  earlier: [{ id: "1", role: "user", text: "Compare Sol with Luna for permission reviews.", isComplete: true }],
  unread: [{ id: "2", role: "assistant", text: "First 101 cases: Sol 2.4 s, Luna 4.2 s. Wrong denials: 6 and 7.", isComplete: true }],
  hasTurnEnded: true,
}
const summary = {
  headline: "Comparing permission reviews",
  pitch: "We are testing whether Luna can reduce the time spent waiting for Sol to review tool calls.",
}
const results = {
  scope: "Preliminary · 101 cases",
  columns: ["Sol", "Luna"],
  rows: [["Median", "2.4 s", "4.2 s"], ["Wrong denials", "6", "7"]],
}

const apply = (reply: Record<string, unknown>, previous: Summary | null = null) =>
  summaryJob.applyReply(previous, reply, look)

test("a pitch fits on its own and never prompts the main model", () => {
  assert.equal(summaryJob.emptyData(), null)
  assert.equal(summaryJob.openItems(summary), "")
  const result = apply({ ...summary, headline: "Comparing\n permission    reviews" })
  assert.deepEqual(result.data, summary)
  assert.equal(result.reminder, null)
})

test("unchanged preserves the exact pitch and results but requires an existing summary", () => {
  const previous = { ...summary, results }
  assert.equal(apply({ unchanged: true }, previous).data, previous)
  assert.throws(() => apply({ unchanged: true }), /summary/)
  assert.throws(() => apply({ unchanged: "true" }, previous))
})

test("a comparison replaces the pitch and a new objective drops the old results", () => {
  const compared = { ...summary, results }
  assert.deepEqual(apply(compared, summary).data, compared)
  const next = { headline: "Designing a sidebar", pitch: "A short summary helps people resume work." }
  assert.deepEqual(apply(next, compared).data, next)
})

test("a single measured result needs no second column or sample size", () => {
  const single = { columns: ["Sol"], rows: [["Median", "2.4 s"]] }
  assert.deepEqual(apply({ ...summary, results: single }).data?.results, single)
})

test("the pitch can use all 100 words and keeps paragraph breaks", () => {
  const paragraph = "word ".repeat(50).trim()
  const pitch = `${paragraph}\n\n${paragraph}`
  assert.equal(apply({ ...summary, pitch }).data?.pitch, pitch)
})

test("empty, oversized and malformed replies cannot replace a good summary", () => {
  for (const invalid of [
    { pitch: " " }, { pitch: "word ".repeat(101) }, { headline: 42 }, { headline: "" },
    { pitch: "x".repeat(1000) }, { results: { ...results, rows: [] } },
    { results: { ...results, rows: [["Median", "2.4 s"]] } },
    { results: { ...results, scope: false } },
    { results: { ...results, rows: Array(5).fill(results.rows[0]) } },
    { results: { ...results, columns: ["Sol", "Luna", "Third"] } },
  ]) assert.throws(() => apply({ ...summary, ...invalid }, summary))
})

test("invented figures in prose, sample sizes or values are rejected", () => {
  for (const reply of [
    { ...summary, pitch: "Luna is 95% faster." },
    { ...summary, results: { ...results, scope: "1101 cases" } },
    { ...summary, results: { ...results, rows: [["Median", "2.4 s", "4.3 s"]] } },
  ]) assert.throws(() => apply(reply, summary), /figure/)
})

test("changing the unit or sign does not turn a known number into a measurement", () => {
  for (const value of ["2.4 ms", "2.4 seconds", "-2.4 s", "6%", "faster", "unknown"]) {
    const table = { columns: ["Sol"], rows: [["Median", value]] }
    assert.throws(() => apply({ ...summary, results: table }), /measurement/, value)
  }
  assert.throws(() => apply({ ...summary, pitch: "Sol was 6% faster." }), /figure/)
})

test("the count of omitted messages cannot supply a figure", () => {
  const messages = [{ ...look.unread[0], text: "x".repeat(12_000) }, ...look.unread]
  const invented = { ...summary, pitch: "Sol runs in 1 second." }
  assert.throws(() => summaryJob.applyReply(null, invented, { ...look, unread: messages }), /figure/)
})

test("a value cannot drop the minus sign or abbreviate its unit", () => {
  for (const [reported, invented] of [["-2.4 s", "2.4 s"], ["2.4 ms", "2.4 m"], ["-2.4 s and 2.4 ms", "2.4 s"]]) {
    const input = { ...look, unread: [{ ...look.unread[0], text: `Change: ${reported}.` }] }
    const value = (cell: string) => ({ ...summary, results: { columns: ["Sol"], rows: [["Change", cell]] } })
    assert.throws(() => summaryJob.applyReply(null, value(invented), input), /measurement/, reported)
    assert.doesNotThrow(() => summaryJob.applyReply(null, value(reported.split(" and ")[0]), input))
  }
})

test("a shortened user request appears once", () => {
  const request = { ...look.earlier[0], text: `Unique request ${"z".repeat(5900)}` }
  const prompt = summaryJob.buildPrompt(null, { ...look, earlier: [request] })
  assert.equal(prompt.split("Unique request").length, 2)
})

test("matching words in tool output cannot displace the latest user request", () => {
  const request = { ...look.earlier[0], text: "stop" }
  const tool = { ...look.unread[0], role: "tool" as const, text: `stop ${"z".repeat(13_000)}` }
  const prompt = summaryJob.buildPrompt(null, { ...look, earlier: [], unread: [request, tool] })
  assert.match(prompt, /Last user request:\nstop/)
})

test("a previous measurement can survive compaction without admitting new numbers", () => {
  const previous = { ...summary, results }
  const compacted = { ...look, unread: [{ ...look.unread[0], text: "Keep the comparison and improve the pitch." }] }
  const improved = { ...previous, pitch: "We compare speed and accuracy for tool reviews." }
  assert.deepEqual(summaryJob.applyReply(previous, improved, compacted).data, improved)
})

test("the model sees the previous summary, the user request and the latest result even after a long turn", () => {
  const huge = { ...look.unread[0], id: "huge", text: "noise ".repeat(50_000) }
  const prompt = summaryJob.buildPrompt(summary, { ...look, unread: [huge, ...look.unread] })
  assert.ok(prompt.length < 25_000)
  assert.ok(prompt.includes(summary.headline))
  assert.ok(prompt.includes(look.earlier[0].text))
  assert.ok(prompt.includes(look.unread[0].text))
  assert.match(prompt, /unchanged/)
  assert.match(prompt, /100 words/)
  assert.match(prompt, /preliminary/i)
})
