import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTranscript, shorten } from "./transcript.js";

/** @param {string} id @param {string} text */
const said = (id, text) => ({ id, role: /** @type {const} */ ("assistant"), text, isComplete: true });

test("a transcript labels each message with its role", () => {
  assert.equal(formatTranscript([said("1", "hello")], 100), "[assistant]\nhello");
});

test("a transcript over budget keeps the newest messages and says so", () => {
  const text = formatTranscript([said("1", "old ".repeat(20)), said("2", "newest")], 40);
  assert.match(text, /^\(1 older message left out\)/);
  assert.match(text, /newest$/);
});

test("a single message over budget is shortened, not left out", () => {
  const text = formatTranscript([said("1", `start${"x".repeat(500)}end`)], 100);
  assert.match(text, /start/);
  assert.match(text, /end$/);
  assert.ok(text.length <= 100);
});

test("shorten keeps the head and the tail within the limit", () => {
  assert.equal(shorten("short", 10), "short");
  const text = shorten("a".repeat(50) + "z".repeat(50), 21);
  assert.equal(text.length, 21);
  assert.match(text, /^a+ … z+$/);
});
