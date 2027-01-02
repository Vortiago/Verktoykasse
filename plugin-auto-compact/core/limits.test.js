import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheLifetime, contextSize, idleMinimum, turnEndLimit } from "./limits.js";

/** @type {import("./settings.js").Settings} */
const settings = { threshold: "70%", max: 300_000, idle: false, waitForSubagents: false };

test("the measured size includes reasoning separately from visible output, as OpenCode reports it", () => {
  assert.equal(contextSize({ input: 100_000, output: 500, reasoning: 1_500, cache: { read: 177_000, write: 1_000 } }), 280_000);
});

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

test("the idle share uses the smaller input or context window, subject to the minimum", () => {
  const idle = { min: 40_000, share: "30%" };
  assert.equal(idleMinimum({ context: 528_000, input: 400_000 }, idle), 120_000);
  assert.equal(idleMinimum({ context: 400_000, input: 272_000 }, idle), 81_600);
  assert.equal(idleMinimum({ context: 432_000, input: 100_000 }, idle), 40_000);
  assert.equal(idleMinimum({ context: 200_000, input: 300_000 }, idle), 60_000);
  assert.equal(idleMinimum({ context: 262_144 }, idle), 78_644);
});

test("a fixed idle minimum still works without a share or a known window", () => {
  assert.equal(idleMinimum({ context: 400_000 }, { min: 150_000 }), 150_000);
  assert.equal(idleMinimum({ context: 0 }, { min: 40_000, share: "30%" }), 40_000);
});

test("decimal shares that land on a whole token do not delay compaction by one", () => {
  const window = { context: 400_000 };
  assert.equal(idleMinimum(window, { min: 40_000, share: "10.3%" }), 41_200);
  assert.equal(turnEndLimit(window, { ...settings, threshold: "10.3%" }), 41_200);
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
