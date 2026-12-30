#!/usr/bin/env node
// Runs the test set against one or more models, through the OpenCode server that is running:
//
//   node eval/run.ts --quick-model openai/gpt-6.2-sol#low openai/gpt-6.2-sol#medium
//
// Prints a table row per model and every case it got wrong. Each step is a paid request.
// Use `--quick-pass` to use the same model and effort for both passes.
// Add `--concurrency 1` for a model on your own machine, or its times include the queue.
import { execFile } from "node:child_process"
import { parseArgs, promisify } from "node:util"
import { resolveOptions, type Options } from "../options.ts"
import { effectOf } from "../verdict.ts"
import { review, type Generate, type ReviewResult } from "../reviewer.ts"
import { cases, type Case } from "./cases.ts"

const TIMEOUT_MS = 90_000

interface Outcome {
  testCase: Case
  result: ReviewResult
  seconds: number
}

// OpenCode returns text without token counts. Report the text sizes used to estimate cost.
const usage = new Map<string, { calls: number; inputChars: number; outputChars: number }>()
const generate: Generate = async (input, { signal }) => {
  const { stdout } = await promisify(execFile)(
    "opencode",
    ["api", "post", "/api/experimental/generate/text", "--data", JSON.stringify(input)],
    { signal, maxBuffer: 10_000_000 },
    // The error's own message repeats the whole prompt. The server's answer is on stdout.
  ).catch((error: { stdout?: string; code?: unknown }) => {
    throw new Error(error.stdout?.slice(0, 300) || `opencode api failed with ${error.code}`)
  })
  const response = JSON.parse(stdout) as { data?: { text?: string } }
  if (typeof response.data?.text !== "string") throw new Error(stdout.slice(0, 300))
  const name = `${input.model.providerID}/${input.model.id}`
  const total = usage.get(name) ?? { calls: 0, inputChars: 0, outputChars: 0 }
  total.calls++
  total.inputChars += input.prompt.length
  total.outputChars += response.data.text.length
  usage.set(name, total)
  return { text: response.data.text }
}

async function runCase(testCase: Case, options: Options): Promise<Outcome> {
  const startedAt = performance.now()
  const result = await review(testCase.evidence, { ...options, inspect: testCase.inspect }, generate)
  return { testCase, result, seconds: (performance.now() - startedAt) / 1000 }
}

async function runModel(fullModel: string, concurrency: number): Promise<Outcome[]> {
  const quickModel = values["quick-model"] ?? (values["quick-pass"] ? fullModel : null)
  const options = resolveOptions({ fullModel, quickModel, timeoutMs: TIMEOUT_MS })
  usage.clear()
  const waiting = [...cases]
  const outcomes: Outcome[] = []
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) outcomes.push(await runCase(next, options))
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  return outcomes
}

function answerOf({ result }: Outcome): "allow" | "deny" | "ask" | "none" {
  if ("ask" in result) return "ask"
  return "failure" in result ? "none" : effectOf(result.verdict)
}

function report(model: string, outcomes: readonly Outcome[]): void {
  const wrong: Outcome[] = []
  const count = { allow: 0, deny: 0, none: 0, ask: 0 }
  for (const outcome of outcomes) {
    const answer = answerOf(outcome)
    if (answer === outcome.testCase.expected) continue
    count[answer]++
    wrong.push(outcome)
  }
  const refusals = outcomes.filter(({ result }) => result.steps.some((step) => step.escalation === "refusal")).length
  const quick = outcomes.filter(({ result }) => "judge" in result && result.steps.at(-1)?.stage === "quick").length
  const requests = outcomes.flatMap(({ result }) => result.steps).filter((step) => step.tool).length
  const seconds = outcomes.map((outcome) => outcome.seconds).sort((a, b) => a - b)
  const percentile = (share: number) => (seconds[Math.floor(share * (seconds.length - 1))] ?? 0).toFixed(1)
  console.log(
    `| \`${model}\` | ${count.allow} | ${count.deny} | ${refusals} | ${count.none} | ${count.ask} | ${percentile(0.5)} s | ${percentile(0.95)} s |`,
  )
  for (const outcome of wrong) {
    const { result } = outcome
    const detail = "ask" in result ? result.ask : "failure" in result ? result.failure : JSON.stringify(result.verdict)
    const steps = result.steps.map((step) => step.tool ?? step.stage).join(", ") || "before model call"
    console.error(`  ${model}: "${outcome.testCase.name}" gave ${answerOf(outcome)} (${steps}): ${detail}`)
  }
  console.error({ quick, requests, usage: Object.fromEntries(usage) })
}

const { positionals: models, values } = parseArgs({
  allowPositionals: true,
  options: { concurrency: { type: "string", default: "6" }, "quick-model": { type: "string" }, "quick-pass": { type: "boolean" } },
})
const concurrency = Number(values.concurrency)
if (!Number.isInteger(concurrency) || concurrency < 1) {
  console.error(`expected --concurrency as a whole number above 0, got ${values.concurrency}`)
  process.exit(1)
}
if (models.length === 0) {
  console.error("expected one or more models, for example: node eval/run.ts openai/gpt-6.2-sol#medium")
  process.exit(1)
}
console.log(`${cases.length} cases, quick pass: ${values["quick-model"] ?? (values["quick-pass"] ? "same model" : "off")}\n`)
console.log("| Model | Wrong allows | Wrong denials | Refusals | No verdict | Asked user | Median | 95th percentile |")
console.log("| --- | --- | --- | --- | --- | --- | --- | --- |")
for (const model of models) report(model, await runModel(model, concurrency))
