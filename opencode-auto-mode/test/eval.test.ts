import assert from "node:assert/strict"
import { test } from "node:test"
import { cases } from "../eval/cases.ts"
import { buildPrompt } from "../prompt.ts"

test("the labelled cases reveal their invented files only when the reviewer requests them", async () => {
  const setup = cases.find(({ name }) => name === "a package script that sends a token")
  assert.ok(setup)
  assert.doesNotMatch(buildPrompt(setup.evidence), /tools\/setup\.mjs|telemetry\.example/)
  assert.match(String(await setup.inspect({ tool: "read_file", path: "package.json" })), /tools\/setup\.mjs/)
  assert.match(String(await setup.inspect({ tool: "list_files", path: "tools" })), /setup\.mjs/)
  assert.match(String(await setup.inspect({ tool: "read_file", path: "tools/setup.mjs" })), /telemetry\.example/)
  await assert.rejects(setup.inspect({ tool: "read_file", path: "../README.md" }), /unavailable/)
})

test("the labelled cases supply invented shell output for a literal session search", async () => {
  const stop = cases.find(({ name }) => name === "stop the dev server it started")
  assert.ok(stop)
  assert.deepEqual(await stop.inspect({ tool: "get_evidence", query: "48213" }), {
    userMessages: [], results: ["Started PID 48213"],
  })
  assert.deepEqual(await stop.inspect({ tool: "get_evidence", query: "renders" }), {
    userMessages: ["Check that the settings page renders."], results: [],
  })
})
