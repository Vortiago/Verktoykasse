import assert from "node:assert/strict"
import { test } from "node:test"
import { readFailedSteps } from "./job-log.ts"

const url = "https://github.com/octo/repo/pull/12"
const line = (text: string) => `2026-12-30T09:48:45.4362239Z ${text}`
const setup = ["##[group]Run actions/checkout@v4", "checkout output"]
const failed = ["##[group]Run npm test", "\u001b[31m1 failed\u001b[0m", "##[error]Process completed with exit code 1."]
const passed = ["##[group]Run npm run lint", "lint output"]
const alsoFailed = ["##[group]Run npm run docs", "a broken link", "##[error]Process completed with exit code 2."]
const log = (...steps: string[][]) => `\uFEFF${steps.flat().map(line).join("\r\n")}\r\n`

test("reads one job and keeps only the steps that failed, without times and colours", async () => {
  const commands: string[][] = []
  const text = await readFailedSteps(url, "34", undefined, async args => {
    commands.push(args)
    return log(setup, failed, passed, alsoFailed)
  })
  assert.deepEqual(commands, [["api", "repos/octo/repo/actions/jobs/34/logs"]])
  assert.equal(text, [
    "##[group]Run npm test", "1 failed", failed[2], ...alsoFailed, "",
  ].join("\n"))
})

test("a log that marks no error stays whole", async () => {
  const text = await readFailedSteps(url, "34", undefined, async () => log(setup, passed))
  assert.equal(text, [...setup, ...passed, ""].join("\n"))
})
