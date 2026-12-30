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

test("a model can override a shared idle rule with a fixed minimum or disable it", () => {
  const idle = { min: 40_000, share: "30%" };
  const settings = readSettings({
    idle, models: { "anthropic/*": { idle: { min: 80_000 } }, "openai/gpt-6-luna": { idle: false } },
  });
  assert.deepEqual(settings(sol).idle, idle);
  assert.deepEqual(settings(opus).idle, { min: 80_000 });
  assert.equal(settings({ ...sol, id: "gpt-6-luna" }).idle, false);
});

test("an idle share must be a positive percentage no larger than 100%", () => {
  for (const share of ["0%", "101%", "30", 30, null]) {
    assert.throws(() => readSettings({ idle: { min: 40_000, share } }), /options\.idle\.share: expected/);
  }
});

test("family patterns cover versions and speeds without changing other models", () => {
  const settings = readSettings({
    models: { "openai/gpt-*-sol*": { input: 272_000, threshold: 220_000 } },
    subscriptions: { "openai/gpt-*-sol*": { input: 400_000, threshold: "75%" } },
  }, new Set(["openai"]));
  assert.equal(settings(sol).input, 400_000);
  assert.equal(settings({ ...sol, id: "gpt-6-sol-fast" }).threshold, "75%");
  assert.equal(settings({ ...sol, id: "gpt-6-terra" }).input, undefined);
  assert.equal(settings(opus).input, undefined);
});

test("the log is off unless it is turned on, and is no setting of a model", () => {
  assert.equal(readLog({}), false);
  assert.equal(readLog({ log: true }), true);
  assert.equal(readSettings({ log: true })(opus).max, 300_000);
  assert.throws(() => readLog({ log: "yes" }), /options\.log: expected true or false, got "yes"/);
  assert.throws(() => readSettings({ models: { "openai/*": { log: true } } }), /openai\/\*: expected .* got log/);
});

test("a mistake fails at once, and names the expected and the found", () => {
  assert.throws(() => readSettings({ threshold: "70" }), /options\.threshold: expected a share .* or a token count, got "70"/);
  assert.throws(() => readSettings({ max: "300k" }), /options\.max: expected a token count above zero, got "300k"/);
  assert.throws(() => readSettings({ waitForSubagents: "yes" }), /options\.waitForSubagents: expected true or false, got "yes"/);
  assert.throws(() => readSettings({ treshold: "70%" }), /expected input, threshold, max, idle or waitForSubagents, got treshold/);
  assert.throws(() => readSettings({ subscriptions: { "openai/*": { input: -1 } } }), /input: expected a token count/);
  assert.throws(() => readSettings({ models: { "a/b": { idle: {} } } }), /a\/b\.idle\.min: expected a token count/);
});
