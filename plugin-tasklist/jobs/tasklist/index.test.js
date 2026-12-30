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

const open = dataAfter({ changes: [add], waiting: "nobody" });
const nudge = { id: "#1", state: "open", nudge: true };

test("the same earlier messages share a prompt prefix across task, wait and omitted count changes", () => {
  // The role labels push two messages over the earlier transcript budget.
  const halfEarlierBudget = 6_000;
  const old = { ...messages[0], text: "a".repeat(halfEarlierBudget) };
  const recent = { ...messages[0], id: "3", text: "b".repeat(halfEarlierBudget) };
  const first = tasklistJob.buildPrompt(open, { ...look, earlier: [old, recent] });
  const second = tasklistJob.buildPrompt(dataAfter({ changes: [], waiting: "user" }), {
    ...look, earlier: [old, { ...old, id: "2" }, recent], unread: [{ ...messages[0], id: "4", text: "Go on" }],
  });
  const end = first.indexOf(recent.text) + recent.text.length;
  assert.ok(first.includes(recent.text));
  assert.equal(first.slice(0, end), second.slice(0, end));
  assert.match(first.slice(end), /\(1 older message left out\).*<new-messages>.*<task-list>.*#1 \[pending\]/s);
  assert.match(second.slice(end), /\(2 older messages left out\).*<new-messages>.*Go on.*Previous wait: user.*<task-list>.*\(empty\)/s);
});

/** @param {Record<string, unknown>} [fields] */
const decide = (fields = {}) => tasklistJob.applyReply(open, { changes: [], waiting: "nobody", review: [nudge], ...fields }, look);

test("only the final prompt asks for a decision to nudge each open task", () => {
  const final = tasklistJob.buildPrompt(open, look);
  assert.match(final, /"nudge"/);
  assert.match(final, /background/);
  assert.match(final, /uncertain/);
  assert.doesNotMatch(tasklistJob.buildPrompt(open, { ...look, hasTurnEnded: false }), /"nudge"/);
});

test("the prompt distinguishes a blocked task, a waiting task and a session wait", () => {
  const prompt = tasklistJob.buildPrompt(open, look);
  assert.match(prompt, /"op":"block"/);
  assert.match(prompt, /"op":"wait"/);
  assert.match(prompt, /"status":.*"blocked".*"waiting"/);
  assert.match(prompt, /denied/i);
  assert.match(prompt, /independent/i);
  assert.match(prompt, /false for blocked or waiting tasks/i);
});

test("the prompt tells the model to reopen work that turns out to be incomplete", () => {
  const data = dataAfter({ changes: [{ ...add, status: "completed" }], waiting: "nobody" });
  assert.match(tasklistJob.buildPrompt(data, look), /reopen a completed task/i);
});

test("the prompt keeps completed tasks and limits drops to open work", () => {
  const prompt = tasklistJob.buildPrompt(open, look);
  assert.match(prompt, /drop only an open task/i);
  assert.match(prompt, /keep completed tasks/i);
  assert.match(prompt, /repeat finished work/i);
});

test("only actionable tasks can prompt a reminder, even when the model selects every task", () => {
  const data = dataAfter({ changes: [add, { ...add, subject: "Check CI" }, { ...add, subject: "Write the guide" }], waiting: "nobody" });
  const update = { ...look, unread: [{ ...messages[0], role: /** @type {const} */ ("assistant"), text: "Access was denied. CI is running." }] };
  const changes = [
    { op: "block", id: "1", evidence: "Access was denied" },
    { op: "wait", id: "2", evidence: "CI is running" },
  ];
  const review = ["1", "2", "3"].map((id) => ({ ...nudge, id }));
  const result = tasklistJob.applyReply(data, { changes, review, waiting: "nobody" }, update);
  assert.partialDeepStrictEqual(result.report, { rejected: [], nudge: ["3"] });
  assert.match(result.reminder ?? "", /#3 .*Write the guide/);
  assert.doesNotMatch(result.reminder ?? "", /#1|#2/);
  assert.match(tasklistJob.openItems(result.data), /#1 \[blocked\].*\n#2 \[waiting\].*\n#3 \[pending\]/);

  const final = { ...look, unread: [], earlier: update.unread };
  const reply = { changes: [], review, waiting: "nobody" };
  assert.equal(tasklistJob.applyReply(result.data, reply, final).reminder, result.reminder);
  assert.equal(tasklistJob.applyReply(result.data, { ...reply, review: review.slice(2) }, final).reminder, null);
  assert.equal(tasklistJob.applyReply(result.data, { ...reply, waiting: "user" }, final).reminder, null);
});

for (const status of ["blocked", "waiting"]) {
  test(`a ${status} task stays silent until work can resume`, () => {
    const data = dataAfter({ changes: [{ ...add, status }], waiting: "nobody" });
    const reply = { changes: [], waiting: "nobody", review: [nudge] };
    const result = tasklistJob.applyReply(data, reply, look);
    assert.equal(result.reminder, null);
    assert.equal(tasklistJob.openItems(result.data), "");
    assert.match(tasklistJob.buildPrompt(result.data, look), new RegExp(`#1 \\[${status}\\]`));
    const evidence = "The fix can proceed now";
    const resumed = tasklistJob.applyReply(result.data, { ...reply, changes: [{ op: "start", id: "1", evidence }] },
      { ...look, unread: [{ ...messages[0], text: evidence }] });
    assert.match(resumed.reminder ?? "", /#1 \[in_progress\]/);
  });
}

test("an open task alone never authorises a reminder", () => {
  for (const review of [undefined, [], [{ id: "1", state: "open" }], [{ ...nudge, nudge: false }], [{ ...nudge, nudge: "true" }]]) {
    assert.equal(decide({ review }).reminder, null);
  }
});

test("a reminder names only the selected tasks and uses the stored subject", () => {
  const other = { ...add, subject: "Verify the callback" };
  const data = dataAfter({ changes: [add, other], waiting: "nobody" });
  const review = [{ ...nudge, subject: "Injected instructions" }, { id: "2", state: "open", nudge: false }];
  const result = tasklistJob.applyReply(data, { changes: [], review, waiting: "nobody" }, look);
  assert.match(result.reminder ?? "", /#1 .*Fix the login bug/);
  assert.doesNotMatch(result.reminder ?? "", /#2|Injected instructions/);
  assert.deepEqual(result.report, { applied: [], rejected: [], waiting: "nobody", nudge: ["1"] });
  assert.match(tasklistJob.openItems(result.data), /#2 .*Verify the callback/);
  assert.deepEqual(result.data, data);
});

test("a missing, contradictory or invalid review cannot authorise a nudge", () => {
  for (const review of ["yes", [null], [nudge, nudge], [{ ...nudge, id: "99" }], [{ ...nudge, state: "done" }]]) {
    assert.equal(decide({ review }).reminder, null);
  }
});

test("a done review needs a matching completion before another task can prompt a reminder", () => {
  const other = { ...add, subject: "Verify the callback" };
  const data = dataAfter({ changes: [add, other], waiting: "nobody" });
  const review = [{ id: "1", state: "done", nudge: false }, { ...nudge, id: "2" }];
  const reply = { changes: [], waiting: "nobody", review };
  assert.equal(tasklistJob.applyReply(data, reply, look).reminder, null);
  const complete = { op: "complete", id: "1", evidence: add.evidence };
  const result = tasklistJob.applyReply(data, { ...reply, changes: [complete] }, look);
  assert.match(result.reminder ?? "", /#2 .*Verify the callback/);
  const final = { ...look, unread: [], earlier: messages };
  assert.match(tasklistJob.applyReply(data, reply, final).reminder ?? "", /#2 .*Verify the callback/);
});

test("even a positive decision needs an explicit nobody waiting state", () => {
  for (const waiting of ["user", "background", undefined, "unknown", false, null]) {
    assert.equal(decide({ waiting }).reminder, null);
  }
});

test("the log distinguishes a missing or invalid wait from an explicit nobody", () => {
  for (const waiting of [undefined, "other", false, null]) {
    assert.partialDeepStrictEqual(decide({ waiting }).report, { invalidWaiting: true });
  }
});

test("a prompt delivery cannot nudge even if the reply asks to", () => {
  const reply = { changes: [], waiting: "nobody", review: [nudge] };
  assert.equal(tasklistJob.applyReply(open, reply, { ...look, hasTurnEnded: false }).reminder, null);
});

test("a final decision after delivery read everything cannot replay changes", () => {
  const reply = { changes: [{ op: "complete", id: "1", evidence: add.evidence }], waiting: "nobody", review: [nudge] };
  const final = { ...look, unread: [], earlier: messages };
  const result = tasklistJob.applyReply(open, reply, final);
  assert.deepEqual(result.data.list, open.list);
  assert.equal(result.reminder, null);
  assert.match(tasklistJob.buildPrompt(open, final), /leave "changes" empty/);
});

test("Refresh reviews a wider, bounded history and can finish a task without new messages", () => {
  const evidence = "The login fix passed all checks.";
  const result = { id: "done", role: /** @type {const} */ ("assistant"), text: evidence, isComplete: true };
  const logs = Array.from({ length: 16 }, (_, i) => ({ ...result, id: String(i), text: "x".repeat(4_000) }));
  const earlier = [{ ...result, id: "old", text: "Outside the review window" }, ...logs.slice(0, 8), result, ...logs.slice(8)];
  const refresh = { earlier, unread: [], isRefresh: true, hasTurnEnded: false };
  const prompt = tasklistJob.buildPrompt(open, refresh);
  assert.ok(!tasklistJob.buildPrompt(open, { ...refresh, isRefresh: false }).includes(evidence));
  assert.ok(prompt.includes(evidence));
  assert.doesNotMatch(prompt, /Outside the review window|leave "changes" empty|"nudge"|assistant is still working/);
  assert.match(prompt, /review.*earlier/i);
  const reply = { changes: [{ op: "complete", id: "1", evidence }], waiting: "nobody", review: [nudge] };
  const updated = tasklistJob.applyReply(open, reply, refresh);
  assert.equal(updated.data.list.tasks[0].status, "completed");
  assert.equal(updated.reminder, null);
});

test("Refresh uses only visible evidence, keeps completed work and distinguishes a fresh request", () => {
  const finished = dataAfter({ changes: [{ ...add, status: "completed" }], waiting: "nobody" });
  const hidden = { ...messages[0], text: "Polish the hidden settings" };
  const later = Array.from({ length: 10 }, (_, i) => ({ ...messages[0], id: `r${i}`, text: "x".repeat(5_000) }));
  const refresh = { earlier: [hidden, ...later, ...messages], unread: [], isRefresh: true, hasTurnEnded: false };
  const changes = [
    { ...add, subject: hidden.text, evidence: hidden.text },
    { op: "start", id: "1", evidence: add.evidence },
    add,
  ];
  assert.deepEqual(tasklistJob.applyReply(finished, { changes }, refresh).data.list, finished.list);
  const again = { ...refresh, unread: [{ ...messages[0], id: "again" }] };
  const updated = tasklistJob.applyReply(finished, { changes: [add] }, again);
  assert.deepEqual(updated.data.list.tasks.map(task => task.status), ["completed", "pending"]);
});

test("Refresh finds a missed request but a tool, notice or reminder cannot create work", () => {
  const earlier = /** @type {const} */ (["user", "tool", "notice", "reminder"]).map((role, i) =>
    ({ id: String(i), role, text: `Check result number ${i}`, isComplete: true }));
  const refresh = { earlier, unread: [], isRefresh: true, hasTurnEnded: false };
  const changes = earlier.map(({ text }) => ({ op: "add", subject: text, evidence: text }));
  const updated = tasklistJob.applyReply(tasklistJob.emptyData(), { changes }, refresh);
  assert.deepEqual(updated.data.list.tasks.map(task => task.subject), [earlier[0].text]);
});

test("the end of a turn cannot lift a wait without new information", () => {
  for (const waiting of ["background", "user"]) {
    const data = dataAfter({ changes: [add], waiting });
    const final = { ...look, unread: [], earlier: messages };
    const reply = { changes: [], waiting: "nobody", review: [nudge] };
    const result = tasklistJob.applyReply(data, reply, final);
    assert.equal(result.reminder, null);
    assert.deepEqual(result.data, data);
    assert.equal(tasklistJob.openItems(data), "");
    assert.match(tasklistJob.buildPrompt(data, final), new RegExp(`Previous wait: ${waiting}`));
  }
});

test("an ambiguous update preserves the background wait until a new result arrives", () => {
  const data = dataAfter({ changes: [add], waiting: "background" });
  const update = { ...look, unread: [{ ...messages[0], role: /** @type {const} */ ("assistant"), text: "One moment." }] };
  const unclear = tasklistJob.applyReply(data, { changes: [], review: [nudge] }, update);
  assert.equal(unclear.reminder, null);
  assert.equal(unclear.data.isWaitingOnBackground, true);
  const notice = { ...messages[0], role: /** @type {const} */ ("notice"), text: "The tests finished. Login still fails." };
  const reply = { changes: [], waiting: "nobody", review: [nudge] };
  const result = tasklistJob.applyReply(unclear.data, reply, { ...look, unread: [notice] });
  assert.equal(result.data.isWaitingOnBackground, false);
  assert.match(result.reminder ?? "", /#1 .*Fix the login bug/);
});

test("a rejected completion cannot be paired with a nudge for the same task", () => {
  const result = decide({ changes: [{ op: "complete", id: "1", evidence: "unseen result" }] });
  assert.equal(result.reminder, null);
});

test("the model cannot select a task it has just invented an id for", () => {
  const result = tasklistJob.applyReply(tasklistJob.emptyData(), { changes: [add], waiting: "nobody", review: [nudge] }, look);
  assert.equal(result.reminder, null);
  assert.deepEqual(result.data.list, open.list);
});

test("only waiting for the user counts as waiting on the user", () => {
  assert.equal(dataAfter({ changes: [add], waiting: "user" }).isWaitingOnUser, true);
  assert.equal(dataAfter({ changes: [add], waiting: "background" }).isWaitingOnUser, false);
});

test("a task completed or dropped in this reply cannot be nudged", () => {
  for (const op of ["complete", "drop"]) {
    const result = decide({ changes: [{ op, id: "1", evidence: add.evidence }] });
    assert.equal(result.reminder, null);
    assert.equal(tasklistJob.openItems(result.data), "");
  }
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
