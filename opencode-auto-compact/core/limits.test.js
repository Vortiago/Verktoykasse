import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheLifetime, turnEndLimit } from "./limits.js";

/** @type {import("./settings.js").Settings} */
const settings = { threshold: "70%", max: 300_000, idle: false, waitForSubagents: false };

test("the limit is a share of the window, up to the maximum", () => {
  assert.equal(turnEndLimit({ context: 262_144 }, settings), 183_500.8);
  assert.equal(turnEndLimit({ context: 432_000 }, settings), 300_000);
});

test("the input limit is the window when it is the smaller one", () => {
  assert.equal(turnEndLimit({ context: 400_000, input: 272_000 }, settings), 190_400);
});

test("a token count ignores the window but keeps the maximum", () => {
  assert.equal(turnEndLimit({ context: 1_000_000 }, { ...settings, threshold: 90_000 }), 90_000);
  assert.equal(turnEndLimit({ context: 1_000_000 }, { ...settings, threshold: 900_000 }), 300_000);
});

test("a model with an unknown window falls back to the maximum", () => {
  assert.equal(turnEndLimit({ context: 0 }, settings), 300_000);
});

test("a configured cache lifetime wins over the provider's default", () => {
  assert.equal(cacheLifetime("anthropic", undefined), 5 * 60_000);
  assert.equal(cacheLifetime("anthropic", "1h"), 60 * 60_000);
  assert.equal(cacheLifetime("openai", undefined), 30 * 60_000);
});

test("an unknown provider has no lifetime until one is configured", () => {
  assert.equal(cacheLifetime("koishi", undefined), undefined);
  assert.equal(cacheLifetime("koishi", "2d"), 2 * 86_400_000);
});
