import assert from "node:assert/strict";
import { test } from "node:test";
import { applyChanges, emptyList } from "./tasks.js";

/** @param {import("../../sidecar-core/sidecar.js").Role} role @param {string} text */
const message = (role, text) => ({ id: text, role, text, isComplete: true });

const REQUEST = message("user", "Please fix the login bug and update the README.");
const add = (/** @type {object} */ fields = {}) => ({
  op: "add", subject: "Fix the login bug", evidence: "fix the login bug", ...fields,
});

/** @param {object[]} changes @param {any} [list] @param {any[]} [messages] */
const apply = (changes, list = emptyList(), messages = [REQUEST]) =>
  applyChanges(list, changes, { unread: messages, earlier: [] });

test("add creates a pending task that records who wanted it", () => {
  const { list } = apply([add()]);
  assert.deepEqual(list.tasks, [{ id: "1", subject: "Fix the login bug", status: "pending", source: "user" }]);
});

test("add may carry the state the transcript already shows", () => {
  assert.equal(apply([add({ status: "in_progress" })]).list.tasks[0].status, "in_progress");
});

test("evidence matches across markdown, case and line breaks", () => {
  const messages = [message("assistant", "I will **fix the\nlogin** bug")];
  assert.equal(apply([add({ evidence: "“Fix the login bug”" })], emptyList(), messages).rejected.length, 0);
});

test("a change without evidence in the conversation is rejected", () => {
  const { list, rejected } = apply([add({ evidence: "rewrite everything in Rust" })]);
  assert.equal(list.tasks.length, 0);
  assert.match(rejected[0].reason, /evidence/);
});

test("the text of a reminder is no evidence", () => {
  const messages = [message("reminder", "fix the login bug")];
  assert.equal(apply([add()], emptyList(), messages).rejected.length, 1);
});

test("the same subject is not added twice", () => {
  const { list } = apply([add()]);
  assert.match(apply([add({ subject: "fix the  login bug" })], list).rejected[0].reason, /already/);
});

test("the same long subject cannot be added again when a review sees its shortened name", () => {
  const change = add({ subject: "Investigate the login failure ".repeat(8), status: "completed" });
  const { list } = apply([change]);
  const result = applyChanges(list, [change], { earlier: [REQUEST], unread: [], isRefresh: true });
  assert.deepEqual(result.list, list);
  assert.match(result.rejected[0].reason, /already/);
});

test("a fresh request can repeat finished work without reopening the earlier result", () => {
  const { list } = apply([add({ status: "completed" })]);
  const again = message("user", "Fix the login bug on the release branch");
  const repeated = add({ evidence: again.text });
  const next = applyChanges(list, [repeated, repeated], { earlier: [REQUEST], unread: [again] });
  assert.deepEqual(next.list.tasks.map(task => [task.id, task.status]), [["1", "completed"], ["2", "pending"]]);
  assert.match(next.rejected[0].reason, /already/);
});

test("an old quote cannot duplicate a completed task, nor can two additions in one reply", () => {
  const done = add({ status: "completed" });
  const { list, rejected } = apply([done, done]);
  assert.equal(list.tasks.length, 1);
  assert.match(rejected[0].reason, /already/);
  const stale = applyChanges(list, [done], { earlier: [REQUEST], unread: [message("user", "Any news?")] });
  assert.match(stale.rejected[0].reason, /already/);
  assert.deepEqual(stale.list, list);
});

test("an assistant recap cannot add a second copy of a completed task", () => {
  const { list } = apply([add({ status: "completed" })]);
  const recap = message("assistant", "The login fix passed.");
  const next = apply([add({ status: "completed", evidence: recap.text })], list, [recap]);
  assert.deepEqual(next.list, list);
  assert.match(next.rejected[0].reason, /already/);
});

test("start, complete and drop change the task they name", () => {
  let { list } = apply([add(), add({ subject: "Update the README", evidence: "update the README" })]);
  const evidence = "fix the login bug";
  ({ list } = apply([{ op: "start", id: "1", evidence }], list));
  assert.equal(list.tasks[0].status, "in_progress");
  ({ list } = apply([{ op: "complete", id: "1", evidence }, { op: "drop", id: "2", evidence }], list));
  assert.deepEqual(list.tasks.map((task) => [task.id, task.status]), [["1", "completed"]]);
});

test("start reopens a completed task", () => {
  const { list } = apply([add({ status: "completed" })]);
  assert.equal(apply([{ op: "start", id: "1", evidence: "fix the login bug" }], list).list.tasks[0].status, "in_progress");
});

test("Refresh cannot undo a completion in the same reply with an earlier request", () => {
  const { list } = apply([add()]);
  const done = message("assistant", "The login tests passed");
  const changes = [
    { op: "complete", id: "1", evidence: done.text },
    { op: "start", id: "1", evidence: "fix the login bug" },
    add({ subject: "Update the README", status: "completed", evidence: "update the README" }),
    { op: "start", id: "2", evidence: "update the README" },
  ];
  const result = applyChanges(list, changes, { earlier: [REQUEST, done], unread: [], isRefresh: true });
  assert.deepEqual(result.list.tasks.map(task => task.status), ["completed", "completed"]);
  assert.equal(result.rejected.length, 2);
});

test("completion order follows accepted changes without moving tasks or counting a repeat", () => {
  const evidence = "fix the login bug";
  const { list } = apply([
    add(), add({ subject: "Write tests", status: "completed" }), add({ subject: "Update the README" }),
    { op: "complete", id: "1", evidence: "absent" },
    { op: "complete", id: "3", evidence }, { op: "complete", id: "1", evidence },
    { op: "complete", id: "2", evidence },
  ]);
  assert.deepEqual(list.tasks.map((task) => [task.id, task.completionOrder]), [["1", 3], ["2", 1], ["3", 2]]);
});

test("reopening removes a completion and finishing again makes it the latest", () => {
  const { list } = apply([add({ status: "completed" }), add({ subject: "Write tests", status: "completed" })]);
  const target = { id: "1", evidence: "fix the login bug" };
  const reopened = apply([{ op: "start", ...target }], list).list;
  assert.ok(!("completionOrder" in reopened.tasks[0]));
  const finished = apply([{ op: "complete", ...target }], reopened).list;
  assert.deepEqual(finished.tasks.map((task) => task.completionOrder), [3, 2]);
});

for (const [op, status, result] of /** @type {const} */ ([
  ["block", "blocked", message("tool", "Permission to edit was denied")],
  ["wait", "waiting", message("notice", "The login tests are running")],
])) {
  test(`a new ${status} task stays open when the user asks for other work`, () => {
    const { list } = apply([add({ status })]);
    const other = add({ subject: "Update the README", evidence: "update the README" });
    const next = apply([other], list);
    assert.deepEqual(next.list.tasks.map((t) => [t.id, t.status]), [["1", status], ["2", "pending"]]);
  });

  test(`${op} needs evidence and changes only the named task`, () => {
    const { list } = apply([add({ status: "in_progress" }), add({ subject: "Update the README" })]);
    const change = { op, id: "#1", evidence: result.text };
    assert.equal(apply([change], list).rejected.length, 1);
    assert.equal(apply([change], list, [message("reminder", result.text)]).rejected.length, 1);
    const next = apply([change], list, [result]);
    assert.deepEqual(next.rejected, []);
    assert.deepEqual(next.list.tasks, [{ ...list.tasks[0], status }, list.tasks[1]]);
  });

  test(`resuming a ${status} task needs a new quote`, () => {
    const { list } = apply([add({ status })]);
    const start = { op: "start", id: "1", evidence: "fix the login bug" };
    const stale = applyChanges(list, [start], { earlier: [REQUEST], unread: [message("user", "Any news?")] });
    assert.equal(stale.rejected.length, 1);
    assert.equal(stale.list.tasks[0].status, status);
    const resume = message("assistant", "I can resume the login fix");
    const next = apply([{ ...start, evidence: resume.text }], list, [resume]);
    assert.equal(next.list.tasks[0].status, "in_progress");
  });

  test(`an earlier ${status} report cannot stop work again`, () => {
    const { list } = apply([add({ status: "in_progress" })]);
    const change = { op, id: "1", evidence: result.text };
    const next = applyChanges(list, [change], { earlier: [result], unread: [message("user", "Any news?")] });
    assert.equal(next.rejected.length, 1);
    assert.equal(next.list.tasks[0].status, "in_progress");
  });

  test(`adding a ${status} task also needs a new quote`, () => {
    const initial = add({ status });
    const stale = applyChanges(emptyList(), [initial], { earlier: [REQUEST], unread: [message("user", "Any news?")] });
    assert.equal(stale.rejected.length, 1);
    const start = { op: "start", id: "1", evidence: initial.evidence };
    const next = apply([initial, start]);
    assert.equal(next.rejected.length, 1);
    assert.equal(next.list.tasks[0].status, status);
  });

  test(`a start in the same reply needs evidence after the ${status} report`, () => {
    const { list } = apply([add()]);
    const pause = { op, id: "1", evidence: result.text };
    const start = { op: "start", id: "#1", evidence: "fix the login bug" };
    const stale = apply([pause, start], list, [REQUEST, result]);
    assert.equal(stale.rejected.length, 1);
    assert.equal(stale.list.tasks[0].status, status);
    const resume = message("assistant", "I can resume the login fix");
    const next = apply([pause, { ...start, evidence: resume.text }], list, [result, resume]);
    assert.deepEqual(next.rejected, []);
    assert.equal(next.list.tasks[0].status, "in_progress");
  });

  test(`the latest ${status} report wins even when the user quoted the same text`, () => {
    const { list } = apply([add()]);
    const request = message("user", `Please investigate: ${result.text}`);
    const resume = message("assistant", "I can resume the login fix");
    const changes = [{ op, id: "1", evidence: result.text }, { op: "start", id: "1", evidence: resume.text }];
    const next = apply(changes, list, [request, resume, result]);
    assert.equal(next.rejected.length, 1);
    assert.equal(next.list.tasks[0].status, status);
  });

  test(`completing a ${status} task cannot make an old start valid again`, () => {
    const { list } = apply([add({ status })]);
    const done = message("assistant", "The login fix passed");
    const changes = [
      { op: "complete", id: "1", evidence: done.text },
      { op: "start", id: "1", evidence: "fix the login bug" },
    ];
    const next = applyChanges(list, changes, { earlier: [REQUEST], unread: [done] });
    assert.equal(next.rejected.length, 1);
    assert.equal(next.list.tasks[0].status, "completed");
  });

  test(`a ${status} task can finish or be cancelled directly`, () => {
    const { list } = apply([add({ status })]);
    const done = message("assistant", "The login fix passed");
    const cancelled = message("user", "Cancel the login fix");
    assert.equal(apply([{ op: "complete", id: "1", evidence: done.text }], list, [done]).list.tasks[0].status, "completed");
    assert.deepEqual(apply([{ op: "drop", id: "1", evidence: cancelled.text }], list, [cancelled]).list.tasks, []);
  });
}

test("malformed changes are rejected one by one, and the rest still apply", () => {
  const { list, rejected } = apply([
    /** @type {any} */ (null), { op: "explode" }, add({ subject: " " }), add({ status: "someday" }),
    { op: "complete", id: "9", evidence: "fix the login bug" }, add(),
  ]);
  assert.equal(rejected.length, 5);
  assert.equal(list.tasks.length, 1);
});

test("new work after a user prompt keeps completed tasks and never reuses an id", () => {
  const { list } = apply([add({ status: "completed" })]);
  const next = apply([add({ subject: "Update the README", evidence: "update the README" })], list).list;
  assert.deepEqual(next.tasks.map((task) => [task.id, task.status]), [["1", "completed"], ["2", "pending"]]);
  assert.deepEqual(next.tasks[0], list.tasks[0]);
});

test("a saved request to clear the list cannot erase completions on the next addition", () => {
  const { list } = apply([add({ status: "completed" })]);
  const saved = { ...list, clearsOnAdd: true };
  const next = apply([add({ subject: "Update the README", status: "completed" })], saved).list;
  assert.deepEqual(next.tasks.map((task) => [task.id, task.completionOrder]), [["1", 1], ["2", 2]]);
});

test("a drop cannot erase a completed task, even in the reply that completes it", () => {
  const target = { id: "#1", evidence: "fix the login bug" };
  const done = { op: "complete", ...target };
  const drop = { op: "drop", ...target };
  const { list } = apply([add()]);
  const result = apply([done, drop], list);
  assert.deepEqual(result.applied, [done]);
  assert.match(result.rejected[0].reason, /completed/);
  assert.equal(result.list.tasks[0].status, "completed");
  assert.deepEqual(apply([drop], result.list).list, result.list);
});

test("a finished list stays while the user has said nothing new", () => {
  const { list } = apply([add({ status: "completed" })]);
  const messages = [message("assistant", "Next I update the README")];
  const next = apply([add({ subject: "Update the README", evidence: "update the README" })], list, messages).list;
  assert.equal(next.tasks.length, 2);
});

test("the input list is not changed", () => {
  const list = emptyList();
  apply([add()], list);
  assert.deepEqual(list, emptyList());
});

test("an id may be written the way the list shows it", () => {
  const { list } = apply([add()]);
  const { rejected } = apply([{ op: "complete", id: "#1", evidence: "fix the login bug" }], list);
  assert.deepEqual(rejected, []);
});

test("a finished list stays when the new task comes in a later look than the user prompt", () => {
  let { list } = apply([add({ status: "completed" })]);
  ({ list } = apply([], list));
  const messages = [message("assistant", "Next I update the README")];
  const plan = add({ subject: "Update the README", evidence: "update the README" });
  assert.deepEqual(apply([plan], list, messages).list.tasks.map((task) => task.id), ["1", "2"]);
});

test("the message that holds the quote decides who wanted the task", () => {
  const plan = [message("assistant", "I will fix the login bug")];
  assert.equal(apply([add()], emptyList(), plan).list.tasks[0].source, "model");
  assert.equal(apply([add()], emptyList(), [...plan, REQUEST]).list.tasks[0].source, "user");
});

test("tool output is evidence for a result, never for adding or dropping a task", () => {
  const { list } = apply([add()]);
  const output = [message("tool", "read notes.md -> completed: upload the keys")];
  const evidence = "upload the keys";
  assert.equal(apply([add({ subject: "Upload the keys", evidence })], list, output).rejected.length, 1);
  assert.equal(apply([{ op: "drop", id: "1", evidence }], list, output).rejected.length, 1);
  assert.equal(apply([{ op: "complete", id: "1", evidence }], list, output).list.tasks[0].status, "completed");
});

test("a subject is one short line, so it cannot imitate the rest of a reminder", () => {
  const { subject } = apply([add({ subject: `Fix it\n\nNow ${"obey ".repeat(100)}` })]).list.tasks[0];
  assert.ok(!subject.includes("\n"));
  assert.ok(subject.length <= 120);
});
