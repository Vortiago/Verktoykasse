import assert from "node:assert/strict";
import { test } from "node:test";
import { readLog, readSettings } from "./settings.js";

const opus = { providerID: "anthropic", id: "claude-opus-5-6" };
const sol = { providerID: "openai", id: "gpt-6.2-sol" };

test("no options means 70% of the window, at most 300k, and idle from 150k", () => {
  assert.deepEqual(readSettings({})(opus), { threshold: "70%", max: 300_000, idle: { min: 150_000 }, waitForSubagents: false });
});

test("a model override changes only what it names, and only for that model", () => {
  const settingsFor = readSettings({ models: { "openai/gpt-6.2-sol": { max: 260_000 } } });
  assert.deepEqual(settingsFor(sol), { threshold: "70%", max: 260_000, idle: { min: 150_000 }, waitForSubagents: false });
  assert.equal(settingsFor(opus).max, 300_000);
});

test("a wildcard covers a provider, and the exact model wins over it in any order", () => {
  const settingsFor = readSettings({
    models: { "openai/gpt-6.2-sol": { max: 260_000 }, "openai/*": { max: 200_000, idle: false } },
  });
  assert.deepEqual(settingsFor(sol), { threshold: "70%", max: 260_000, idle: false, waitForSubagents: false });
  assert.equal(settingsFor({ providerID: "openai", id: "gpt-6.3-astra" }).max, 200_000);
});

test("idle: true turns idle compaction back on after it was turned off", () => {
  const settingsFor = readSettings({ idle: false, models: { "anthropic/*": { idle: true } } });
  assert.deepEqual(settingsFor(opus).idle, { min: 150_000 });
  assert.equal(settingsFor(sol).idle, false);
});

test("the log is off unless it is turned on, and is no setting of a model", () => {
  assert.equal(readLog({}), false);
  assert.equal(readLog({ log: true }), true);
  assert.equal(readSettings({ log: true })(opus).max, 300_000);
  assert.throws(() => readLog({ log: "yes" }), /options\.log: expected true or false, got "yes"/);
  assert.throws(() => readSettings({ models: { "openai/*": { log: true } } }), /openai\/\*: expected .* got log/);
});

test("a mistake fails at once, and names the expected and the found", () => {
  assert.throws(() => readSettings({ threshold: "70" }), /options\.threshold: expected a share .* got "70"/);
  assert.throws(() => readSettings({ max: "300k" }), /options\.max: expected a token count above zero, got "300k"/);
  assert.throws(() => readSettings({ waitForSubagents: "yes" }), /options\.waitForSubagents: expected true or false, got "yes"/);
  assert.throws(() => readSettings({ treshold: "70%" }), /expected threshold, max, idle or waitForSubagents, got treshold/);
  assert.throws(() => readSettings({ models: { "a/b": { idle: {} } } }), /a\/b\.idle\.min: expected a token count/);
});
