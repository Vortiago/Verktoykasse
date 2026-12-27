import assert from "node:assert/strict";
import { test } from "node:test";
import { readSettings } from "./settings.js";

test("no options means Haiku at low effort", () => {
  assert.deepEqual(readSettings({}), {
    model: { providerID: "anthropic", id: "claude-haiku-5-5" },
    effort: "low",
  });
});

test("a model id may hold a slash", () => {
  assert.deepEqual(readSettings({ model: "ollama/qwen/qwen3", effort: "high" }), {
    model: { providerID: "ollama", id: "qwen/qwen3" },
    effort: "high",
  });
});

test("another model without an effort uses that model's own default", () => {
  assert.equal(readSettings({ model: "koishi/qwen4-35b-a3b-mtp" }).effort, undefined);
});

test("a malformed setting names the expected and the found", () => {
  assert.throws(() => readSettings({ model: "haiku" }), /expected model as "provider\/model", got "haiku"/);
  assert.throws(() => readSettings({ effort: 3 }), /expected effort as text, got 3/);
});
