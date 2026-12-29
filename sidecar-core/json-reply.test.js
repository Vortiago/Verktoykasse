import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJsonReply } from "./json-reply.js";

test("a bare object, a fenced one, and one with text around it all parse", () => {
  for (const text of ['{"a":1}', '```json\n{"a":1}\n```', 'Here it is: {"a":1} Done.']) {
    assert.deepEqual(parseJsonReply(text), { a: 1 });
  }
});

test("a thinking block is not part of the reply", () => {
  assert.deepEqual(parseJsonReply('<think>maybe {"a":0}?</think>{"a":1}'), { a: 1 });
});

test("text without an object names what it found", () => {
  assert.throws(() => parseJsonReply("no changes"), /expected a JSON object, got "no changes"/);
});

test("a broken object throws", () => {
  assert.throws(() => parseJsonReply('{"a":'), /expected a JSON object/);
  assert.throws(() => parseJsonReply('{"a":,}'), /expected a JSON object/);
});
