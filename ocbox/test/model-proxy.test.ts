// Only worker-local tools and messages cross the inference boundary.
import assert from "node:assert/strict"
import { test } from "node:test"
import { chatConversation, modelRequest } from "../proxy/model.ts"

const input = [{ type: "message", role: "user", content: "Read the note" }]
const tools = [{ type: "function", name: "read", parameters: { type: "object" } }]
const selection = { id: "fixture", variant: "medium" }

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

const chat = { model: selection.id, messages: [
  { role: "user", content: "Read the note" },
  { role: "assistant", content: null, reasoning_content: "Choose a local tool", tool_calls: [
    { type: "function", id: "call_read", function: { name: "read", arguments: "{}" } },
  ] },
  { role: "tool", content: "The note", tool_call_id: "call_read" },
], tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }] }

test("Chat Completions keeps local tool turns and discards worker routing and provider options", () => {
  const request = chatConversation(selection, {
    ...chat, headers: { authorization: "untrusted" }, url: "https://example.org", reasoning_effort: "medium",
    temperature: 9, thinking: false, store: true, previous_response_id: "another session",
  })
  assert.deepEqual(JSON.parse(JSON.stringify(request)), { messages: chat.messages, tools: chat.tools })
})

test("Chat Completions rejects overrides, hosted tools, and remote media or files", () => {
  for (const override of [
    { model: "another" }, { reasoning_effort: "high" }, { tools: [{ type: "mcp" }] },
    { tool_choice: { type: "function", function: { name: "not_declared" } } },
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.org/image" } }] }] },
    { messages: [{ role: "user", content: [{ type: "file", file: { file_id: "stored" } }] }] },
    { messages: [{ role: "assistant", tool_calls: [{ type: "web_search" }] }] },
  ]) assert.throws(() => chatConversation(selection, { ...chat, ...override }))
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
