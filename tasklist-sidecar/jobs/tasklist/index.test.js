import assert from "node:assert/strict";
import { test } from "node:test";
import { tasklistJob } from "./index.js";

const messages = [{ id: "1", role: /** @type {const} */ ("user"), text: "Fix the login bug", isComplete: true }];
const look = { unread: messages, earlier: [], hasTurnEnded: true };
const add = { op: "add", subject: "Fix the login bug", evidence: "Fix the login bug" };

/** @param {Record<string, unknown>} reply */
const dataAfter = (reply) => tasklistJob.applyReply(tasklistJob.emptyData(), reply, look).data;

test("the prompt holds the open tasks and the new messages", () => {
  const prompt = tasklistJob.buildPrompt(dataAfter({ changes: [add], waiting: "nobody" }), look);
  assert.match(prompt, /#1 \[pending\] Fix the login bug/);
  assert.match(prompt, /\[user\]\nFix the login bug/);
});

test("an open task gives a reminder that names it", () => {
  assert.match(tasklistJob.buildReminder(dataAfter({ changes: [add], waiting: "nobody" }))?.text ?? "", /#1 .*Fix the login bug/);
});

test("no reminder while the open work waits for the user or for background work", () => {
  for (const waiting of ["user", "background"]) {
    assert.equal(tasklistJob.buildReminder(dataAfter({ changes: [add], waiting })), null);
  }
});

test("only waiting for the user counts as waiting on the user", () => {
  assert.equal(dataAfter({ changes: [add], waiting: "user" }).isWaitingOnUser, true);
  assert.equal(dataAfter({ changes: [add], waiting: "background" }).isWaitingOnUser, false);
});

test("no reminder for a finished list", () => {
  assert.equal(tasklistJob.buildReminder(dataAfter({ changes: [{ ...add, status: "completed" }], waiting: "nobody" })), null);
});

test("a reply without a list of changes throws", () => {
  assert.throws(() => dataAfter({ waiting: "nobody" }), /expected changes as a list/);
});

test("the review in a reply changes nothing by itself, because it has no evidence", () => {
  const data = dataAfter({ changes: [add], waiting: "nobody" });
  const reply = { review: [{ id: "1", state: "done" }], changes: [], waiting: "nobody" };
  const { data: after } = tasklistJob.applyReply(data, reply, { unread: [], earlier: [], hasTurnEnded: false });
  assert.deepEqual(after.list, data.list);
});
