import assert from "node:assert/strict"
import { test } from "node:test"
import type { Look } from "../../sidecar-core/sidecar.js"
import { summaryJob, type Summary } from "./index.ts"
import { visiblePitch } from "./pitch.ts"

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

function assertPitchAtLimit(pitch: string) {
  assert.equal(apply({ ...summary, pitch }).data?.pitch, pitch)
  assert.throws(() => apply({ ...summary, pitch: `${pitch} extra` }), /long/)
}

test("a 250-word pitch preserves bold text and paragraph breaks", () => {
  const paragraph = "evidence ".repeat(83).trim()
  assertPitchAtLimit(`**${paragraph} evidence**\n\n${paragraph}\n\n${paragraph}`)
})

test("the prompt asks for a fuller pitch without padding a short request", () => {
  const prompt = summaryJob.buildPrompt(null, { earlier: [], unread: look.earlier, hasTurnEnded: false })
  assert.match(prompt, /80 to 120 words/)
  assert.match(prompt, /blank line/i)
  assert.match(prompt, /shorter.*evidence/i)
  assert.match(prompt, /goal.*without claiming/i)
})

test("an investigation describes the symptom and what is still unknown", () => {
  const prompt = summaryJob.buildPrompt(null, look)
  assert.match(prompt, /headline is the title of the session.*specific subject/i)
  assert.match(prompt, /symptom.*unknown/i)
})

test("a proposal stays distinct from completed changes", () => {
  const prompt = summaryJob.buildPrompt(null, look)
  assert.match(prompt, /proposal.*would/i)
  assert.match(prompt, /unfinished work.*completed changes/i)
})

test("only a saved summary can be kept unchanged", () => {
  assert.doesNotMatch(summaryJob.buildPrompt(null, look), /"unchanged":true/)
  assert.match(summaryJob.buildPrompt(summary, look), /"unchanged":true/)
})

test("a status request keeps the work in focus and calls for a rewrite of a saved progress report", () => {
  const request = { ...look.earlier[0], text: "Any news?" }
  const previous = { ...summary, pitch: "I am timing reviews. Next I will compare the results." }
  const prompt = summaryJob.buildPrompt(previous, { earlier: look.earlier, unread: [request], hasTurnEnded: false })
  assert.ok(prompt.includes(previous.pitch))
  assert.match(prompt, /status.*underlying.*findings/i)
  assert.match(prompt, /rewrite.*first.person.*progress report.*even.*facts/i)
})

test("a rewrite for tone keeps the relevant results table", () => {
  const previous = { ...summary, results }
  const prompt = summaryJob.buildPrompt(previous, look)
  assert.ok(prompt.includes(JSON.stringify(results)))
  assert.match(prompt, /rewriting.*voice.*keep.*results/i)
})

test("the final instructions keep the assistant's voice out of the headline and pitch", () => {
  const answer = { ...look.unread[0], text: "I found a delay. I will check the logs." }
  const prompt = summaryJob.buildPrompt(null, { ...look, unread: [answer] })
  const answerStart = prompt.lastIndexOf(answer.text)
  assert.ok(answerStart >= 0)
  const instructions = prompt.slice(answerStart + answer.text.length)
  assert.match(instructions, /work.*subject.*headline and pitch/i)
  assert.match(instructions, /never use first.person.*"I".*"we"/i)
  assert.match(instructions, /progress reports/i)
  assert.match(instructions, /omit.*assistant.*promises.*next turn/i)
})

test("the prompt highlights the main point and lists each piece of work", () => {
  const prompt = summaryJob.buildPrompt(null, look)
  assert.match(prompt, /Markdown.*only.*pitch/i)
  assert.match(prompt, /headline.*results.*plain text/i)
  assert.match(prompt, /lead with.*\*\*bold\*\*.*finding or decision/i)
  assert.match(prompt, /bullet for each main piece of work, oldest first/i)
  for (const style of ["italics", "inline code"]) assert.ok(prompt.includes(style))
  assert.doesNotMatch(prompt, /write plain prose|sparingly/i)
})

test("the example is a valid pitch with separate paragraphs and bullets in the target range", () => {
  const prompt = summaryJob.buildPrompt(null, look)
  const example = prompt.split("\n").find(line => line.startsWith('{"headline"'))
  assert.ok(example)
  const pitch = apply(JSON.parse(example)).data?.pitch
  assert.ok(pitch)
  assert.match(pitch, /^\*\*.+?\*\*.*\n\n- .+\n- [^]*\n\nNow: /)
  assert.match(pitch, /(?<!\*)\*[^*\n]+\*(?!\*)/)
  const text = visiblePitch(pitch)
  assert.doesNotMatch(text, /\b(I|we|my|our)\b/i)
  const words = text.split(/\s+/).length
  assert.ok(words >= 80 && words <= 120)
})

test("a change of approach rules out keeping the previous pitch before the assistant answers", () => {
  const request = { ...look.earlier[0], text: "Keep the comparison, but measure accuracy instead of speed." }
  const prompt = summaryJob.buildPrompt(summary, { earlier: look.earlier, unread: [request], hasTurnEnded: false })
  assert.ok(prompt.includes(request.text))
  assert.match(prompt, /latest user request.*goal and approach/i)
  assert.match(prompt, /unchanged.*goal.*approach/i)
})

test("a completed turn calls for the outcome even when the goal stays the same", () => {
  const prompt = summaryJob.buildPrompt(summary, look)
  assert.match(prompt, /replace.*plans.*confirmed outcomes/i)
  assert.match(prompt, /unchanged.*latest.*results.*format/i)
  assert.ok(prompt.includes(summary.pitch))
  assert.ok(prompt.includes(look.unread[0].text))
})

test("the pitch keeps separate bullets, emphasis and inline code alongside a plain results table", () => {
  const intro = "**Sol is faster** than `Luna`."
  const pitch = `${intro}\r\n \r\n\r\n - Median: **2.4 s**   \r\n - *Preliminary*:\t101 cases.`
  assert.deepEqual(apply({ ...summary, pitch, results }).data, {
    ...summary,
    pitch: `${intro}\n\n- Median: **2.4 s**\n- *Preliminary*: 101 cases.`,
    markdown: true,
    results,
  })
})

test("bullet markers leave room for all 250 words without lifting the limit", () => {
  const item = "word ".repeat(125).trim()
  assertPitchAtLimit(`- ${item}\n- ${item}`)
})

test("emphasis cannot hide a change of sign, percentage or value", () => {
  for (const pitch of ["Sol: -**2.4 s**", "Sol: **6**%", "Sol: **6**7 cases", "Sol: `8 s`", "***6***%", "**Gain: `6`%**"]) {
    assert.throws(() => apply({ ...summary, pitch }), /figure/, pitch)
  }
})

test("the visible percentage stays evidence after the conversation is compacted", () => {
  const input = { ...look, unread: [{ ...look.unread[0], text: "Wrong denials: 6%." }] }
  const previous = summaryJob.applyReply(null, { ...summary, pitch: "Wrong denials: **6**%." }, input).data
  const compacted = { ...look, unread: [] }
  const update = (pitch: string) => summaryJob.applyReply(previous, { ...summary, pitch }, compacted)
  assert.equal(update("The rate is **6%**.").data?.pitch, "The rate is **6%**.")
  assert.throws(() => update("There were 6 denials."), /figure/)
})

test("literal underscores and spaces in commands keep their meaning", () => {
  const pitch = 'Compare model_6_7 with `grep "a  b" log`.'
  assert.equal(apply({ ...summary, pitch }).data?.pitch, pitch)
})

test("the word limit counts what is visible inside inline code", () => {
  assertPitchAtLimit("word ".repeat(249) + "` foo `")
})

test("the pitch cannot add another results table, links or HTML to the dialog", () => {
  for (const pitch of ["# Results", "Sol | Luna\n--- | ---\n6 | 7", "[results](https://example.org)", "<b>Sol</b>", "```sh\nls\n```"]) {
    assert.throws(() => apply({ ...summary, pitch }, summary), /Markdown/, pitch)
  }
})

test("existing plain text keeps its literal punctuation when the model keeps the pitch", () => {
  const previous = { ...summary, pitch: "Compute a*b*c." }
  assert.deepEqual(apply({ unchanged: true }, previous).data, previous)
  assert.deepEqual(apply(previous).data, { ...previous, markdown: true })
})

test("empty, oversized and malformed replies cannot replace a good summary", () => {
  for (const invalid of [
    { pitch: " " }, { pitch: "word ".repeat(251) }, { headline: 42 }, { headline: "" },
    { pitch: "x".repeat(2501) },
  ]) assert.throws(() => apply({ ...summary, ...invalid }, summary))
})

test("an unusable table is left out and does not cost the pitch", () => {
  for (const invalid of [
    { rows: [] }, { rows: [["Median", "2.4 s"]] }, { rows: Array(5).fill(results.rows[0]) },
    { scope: false }, { scope: "x".repeat(65) }, { scope: "1101 cases" },
    { columns: ["Sol", "Luna", "Third"] }, { columns: ["Sol", "Luna 9"] },
  ]) assert.deepEqual(apply({ ...summary, results: { ...results, ...invalid } }).data, summary, JSON.stringify(invalid))
})

test("a malformed row or one with an invented figure is left out, and the other rows stay", () => {
  const [median, denials] = results.rows
  for (const invented of [["Median", "2.4 s", "4.3 s"], ["Median of 99", "2.4 s", "4.2 s"]]) {
    assert.deepEqual(apply({ ...summary, results: { ...results, rows: [invented, denials] } }).data,
      { ...summary, results: { ...results, rows: [denials] } })
  }
  assert.deepEqual(apply({ ...summary, results: { ...results, rows: [median] } }).data?.results?.rows, [median])
  for (const malformed of [["Median", "2.4 s"], ["Median", "2.4 s", 4.2], ["x".repeat(41), "2.4 s", "4.2 s"], "Median"]) {
    assert.deepEqual(apply({ ...summary, results: { ...results, rows: [malformed, denials] } }).data?.results?.rows, [denials])
  }
})

test("an invented figure in the headline or pitch rejects the reply", () => {
  for (const invalid of [{ pitch: "Luna is 95% faster." }, { headline: "Luna is 95% faster" }]) {
    assert.throws(() => apply({ ...summary, ...invalid }, summary), /figure/)
  }
})

test("changing the unit or sign does not turn a known number into a measurement", () => {
  for (const value of ["2.4 ms", "2.4 seconds", "-2.4 s", "6%", "faster", "unknown"]) {
    const table = { columns: ["Sol"], rows: [["Median", value]] }
    assert.deepEqual(apply({ ...summary, results: table }).data, summary, value)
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
    const rows = (cell: string) => summaryJob.applyReply(null, value(cell), input).data?.results?.rows.length
    assert.equal(rows(invented), undefined, reported)
    assert.equal(rows(reported.split(" and ")[0]), 1)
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
  assert.match(prompt, /150 words/)
  assert.match(prompt, /preliminary/i)
})

test("a new request revises the summary of the whole session instead of replacing it", () => {
  const prompt = summaryJob.buildPrompt(summary, look)
  assert.match(prompt, /whole work session/i)
  assert.match(prompt, /keep a bullet for every main piece of work/i)
  assert.match(prompt, /new request adds to the session.*never replaces/i)
  assert.match(prompt, /bold sentence describes all the bullets.*never only the newest/i)
})

test("the headline stays unless the user moves the session to another subject", () => {
  const prompt = summaryJob.buildPrompt(summary, look)
  assert.match(prompt, /copy the current headline word for word/i)
  assert.match(prompt, /new one only when the user has moved the session to another subject/i)
  assert.doesNotMatch(summaryJob.buildPrompt(null, look), /current headline/i)
})
