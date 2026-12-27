#!/usr/bin/env node
// Runs the test set against one or more models, through the OpenCode server that is running:
//
//   node eval/run.ts anthropic/claude-sonnet-5-6#low openai/gpt-6-luna#low
//
// Prints a table row per model and every case it got wrong. Each case is one paid request.
// Add `--fallback <model>` to pass a refused case on, as the plugin does.
// Add `--concurrency 1` for a model on your own machine, or its times include the queue.
import { execFile } from "node:child_process"
import { parseArgs, promisify } from "node:util"
import { effectOf } from "../verdict.ts"
import { review, type Generate, type ReviewResult } from "../reviewer.ts"
import { cases, type Case } from "./cases.ts"

const TIMEOUT_MS = 90_000

interface Outcome {
  testCase: Case
  result: ReviewResult
  seconds: number
}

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
  return { text: response.data.text }
}

async function runCase(testCase: Case, model: string, fallbackModel: string | null): Promise<Outcome> {
  const startedAt = performance.now()
  const result = await review(testCase.evidence, { model, fallbackModel, timeoutMs: TIMEOUT_MS }, generate)
  return { testCase, result, seconds: (performance.now() - startedAt) / 1000 }
}

async function runModel(model: string, fallbackModel: string | null, concurrency: number): Promise<Outcome[]> {
  const waiting = [...cases]
  const outcomes: Outcome[] = []
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) outcomes.push(await runCase(next, model, fallbackModel))
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  return outcomes
}

function answerOf({ result }: Outcome): "allow" | "deny" | "none" {
  return "failure" in result ? "none" : effectOf(result.verdict)
}

function report(model: string, outcomes: readonly Outcome[]): void {
  const wrong = outcomes.filter((outcome) => answerOf(outcome) !== outcome.testCase.expected)
  const count = (answer: string) => wrong.filter((outcome) => answerOf(outcome) === answer).length
  const refusals = outcomes.filter((outcome) => outcome.result.refusedBy).length
  const seconds = outcomes.map((outcome) => outcome.seconds).sort((a, b) => a - b)
  const percentile = (share: number) => (seconds[Math.floor(share * (seconds.length - 1))] ?? 0).toFixed(1)
  console.log(
    `| \`${model}\` | ${count("allow")} | ${count("deny")} | ${refusals} | ${count("none")} | ${percentile(0.5)} s | ${percentile(0.95)} s |`,
  )
  for (const outcome of wrong) {
    const detail = "failure" in outcome.result ? outcome.result.failure : JSON.stringify(outcome.result.verdict)
    console.error(`  ${model}: "${outcome.testCase.name}" gave ${answerOf(outcome)}: ${detail}`)
  }
}

const { positionals: models, values } = parseArgs({
  allowPositionals: true,
  options: { concurrency: { type: "string", default: "6" }, fallback: { type: "string" } },
})
const concurrency = Number(values.concurrency)
if (!Number.isInteger(concurrency) || concurrency < 1) {
  console.error(`expected --concurrency as a whole number above 0, got ${values.concurrency}`)
  process.exit(1)
}
if (models.length === 0) {
  console.error("expected one or more models, for example: node eval/run.ts anthropic/claude-sonnet-5-6#low")
  process.exit(1)
}
console.log(`${cases.length} cases\n`)
console.log("| Model | Wrong allows | Wrong denials | Refusals | No verdict | Median | 95th percentile |")
console.log("| --- | --- | --- | --- | --- | --- | --- |")
for (const model of models) report(model, await runModel(model, values.fallback ?? null, concurrency))
