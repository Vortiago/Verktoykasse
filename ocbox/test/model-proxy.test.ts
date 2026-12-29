// Only worker-local tools and messages cross the inference boundary.
import assert from "node:assert/strict"
import { test } from "node:test"
import { modelRequest } from "../proxy/model.ts"

const input = [{ type: "message", role: "user", content: "Read the note" }]
const tools = [{ type: "function", name: "read", parameters: { type: "object" } }]
const selection = { id: "gpt-6.2-sol", variant: "medium" }

test("the host fixes the provider request and strips routing and stored conversation fields", () => {
  const request = modelRequest(selection, {
    model: selection.id, input, tools, previous_response_id: "other", url: "https://example.org",
    service_tier: "priority", store: true, stream: false, headers: { Authorization: "other" },
  })
  assert.deepEqual(request, {
    model: selection.id, input, tools, instructions: "", stream: true, store: false,
    reasoning: { effort: "medium" }, include: ["reasoning.encrypted_content"],
  })
})

test("reject another model, another effort, remote tools and references to stored data", () => {
  for (const override of [
    { model: "another" }, { reasoning: { effort: "high" } }, { tools: [{ type: "mcp" }] },
    { input: [{ type: "additional_tools", tools: [{ type: "web_search" }] }] },
    { input: [{ type: "item_reference", id: "other" }] },
    { input: [{ type: "message", content: [{ type: "input_file", file_id: "other" }] }] },
  ]) {
    assert.throws(() => modelRequest(selection, { model: selection.id, input, tools, ...override }))
  }
})
