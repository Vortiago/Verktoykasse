import assert from "node:assert/strict";
import { test } from "node:test";
import { tasklistJob } from "./index.js";

const messages = [{ id: "1", role: /** @type {const} */ ("user"), text: "Fix the login bug", isComplete: true }];
const look = { unread: messages, earlier: [], hasTurnEnded: true };
const add = { op: "add", subject: "Fix the login bug", source: "user", evidence: "Fix the login bug" };

/** @param {Record<string, unknown>} reply */
const dataAfter = (reply) => tasklistJob.applyReply(tasklistJob.emptyData(), reply, look).data;

test("the prompt holds the open tasks and the new messages", () => {
  const prompt = tasklistJob.buildPrompt(dataAfter({ changes: [add], waiting: false }), look);
  assert.match(prompt, /#1 \[pending\] Fix the login bug/);
  assert.match(prompt, /\[user\]\nFix the login bug/);
});

test("an open task gives a reminder that names it", () => {
  assert.match(tasklistJob.buildReminder(dataAfter({ changes: [add], waiting: false }))?.text ?? "", /#1 .*Fix the login bug/);
});

test("no reminder while the main model waits on the user", () => {
  assert.equal(tasklistJob.buildReminder(dataAfter({ changes: [add], waiting: true })), null);
});

test("no reminder for a finished list", () => {
  assert.equal(tasklistJob.buildReminder(dataAfter({ changes: [{ ...add, status: "completed" }], waiting: false })), null);
});

test("a reply without a list of changes throws", () => {
  assert.throws(() => dataAfter({ waiting: false }), /expected changes as a list/);
});
