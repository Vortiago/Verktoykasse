import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "./sidecar.js";

/** @param {Parameters<typeof core.createSidecar>[0]} parts */
const createSidecar = (parts) => core.createSidecar({ retryDelaysMs: [], ...parts });

const SESSION = "s1";

/** @param {string} id @param {import("./sidecar.js").Role} role @param {string} text */
const message = (id, role, text, isComplete = true) => ({ id, role, text, isComplete });

/** A job that stores every reply, and keeps one item open until a reply says `isDone`. */
function echoJob() {
  return {
    maxUnreadChars: 1_000,
    emptyData: () => ({ replies: /** @type {any[]} */ ([]) }),
    /** @param {any} data @param {any} look */
    buildPrompt: (data, look) => JSON.stringify({ count: data.replies.length, ...look }),
    /** @param {any} data @param {any} reply */
    applyReply: (data, reply) => ({
      data: { replies: [...data.replies, reply] },
      report: reply,
      reminder: reply.isDone ? null : "still open",
    }),
    /** @param {any} data */
    openItems: (data) => {
      const last = data.replies.at(-1);
      return !last || last.isDone ? "" : last.openItems ?? "a";
    },
  };
}

/** @param {Partial<import("./sidecar.js").Host>} [overrides] */
function fakeHost(overrides = {}) {
  const records = {
    messages: /** @type {import("./sidecar.js").Message[]} */ ([]),
    states: new Map(),
    prompts: /** @type {any[]} */ ([]),
    reminders: /** @type {string[]} */ ([]),
    logs: /** @type {any[]} */ ([]),
  };
  /** @type {import("./sidecar.js").Host} */
  const host = {
    readMessages: async () => records.messages,
    generate: async (prompt) => {
      records.prompts.push(JSON.parse(prompt));
      return "{}";
    },
    load: (id) => records.states.get(id),
    save: (id, state) => void records.states.set(id, state),
    log: (_id, entry) => void records.logs.push(entry),
    canRemind: async () => true,
    remind: async (_id, text) => {
      records.reminders.push(text);
      return true;
    },
    ...overrides,
  };
  return { host, records };
}

test("a look sends only the unread messages, with the read ones as earlier context", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "user", "one")];
  await sidecar.promptDelivered(SESSION);
  records.messages.push(message("2", "assistant", "two"));
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts[1].unread.map((/** @type {any} */ m) => m.id), ["2"]);
  assert.deepEqual(records.prompts[1].earlier.map((/** @type {any} */ m) => m.id), ["1"]);
});

test("an incomplete message stays unread until it is complete", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "user", "one"), message("2", "assistant", "tw", false)];
  await sidecar.promptDelivered(SESSION);
  records.messages[1] = message("2", "assistant", "two");
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts.map((p) => p.unread.map((/** @type {any} */ m) => m.id)), [["1"], ["2"]]);
});

test("nothing new, or only a reminder, costs no model call", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  await sidecar.promptDelivered(SESSION);
  records.messages = [message("1", "reminder", "still open")];
  await sidecar.promptDelivered(SESSION);
  assert.equal(records.prompts.length, 0);
});

test("manual refresh reads the conversation again once and keeps the job's saved data", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "user", "Compare the models")];
  await sidecar.promptDelivered(SESSION);
  await sidecar.refresh(SESSION);
  await sidecar.promptDelivered(SESSION);
  assert.equal(records.prompts.length, 2);
  assert.equal(records.prompts[1].count, 1);
  assert.deepEqual(records.prompts[1].unread, records.messages);
  assert.deepEqual(records.reminders, []);
});

test("a refresh of a finished turn cannot repeat a reminder", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "Stopped")];
  await sidecar.turnEnded(SESSION);
  await sidecar.refresh(SESSION);
  assert.equal(records.prompts.length, 2);
  assert.deepEqual(records.reminders, ["still open"]);
});

test("a refresh of a long finished turn rereads the latest batch once and keeps the earlier messages read", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = ["1", "2", "3"].map((id) => message(id, "assistant", "x".repeat(450)));
  await sidecar.turnEnded(SESSION);
  await sidecar.refresh(SESSION);
  await sidecar.promptDelivered(SESSION);
  assert.equal(records.prompts.length, 3);
  assert.deepEqual(records.prompts[2].unread, records.messages.slice(1));
  assert.deepEqual(records.prompts[2].earlier, records.messages.slice(0, 1));
  assert.deepEqual(records.reminders, ["still open"]);
});

test("a job that reviews history can correct an earlier decision without replaying a request", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: { ...echoJob(), reviewEarlier: true }, host });
  const history = [message("u", "user", "Fix the login"), message("a", "assistant", "The login works")];
  records.messages = history;
  await sidecar.turnStopped(SESSION);
  await sidecar.refresh(SESSION);
  assert.deepEqual(records.prompts[1], { count: 1, unread: [], earlier: history, hasTurnEnded: false, isRefresh: true });
  assert.deepEqual(records.states.get(SESSION).seen, ["u", "a"]);
  assert.deepEqual(records.reminders, []);
  await sidecar.turnStopped(SESSION);
  assert.equal(records.prompts.length, 2);
});

test("a refresh with a pending reminder can review earlier results without sending another reminder", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: { ...echoJob(), reviewEarlier: true }, host });
  records.messages = [message("a", "assistant", "Tests passed")];
  await sidecar.turnStopped(SESSION);
  records.messages.push(message("r", "reminder", "Check the tests"));
  await sidecar.refresh(SESSION);
  assert.equal(records.prompts.length, 2);
  assert.equal(records.prompts[1].isRefresh, true);
  assert.deepEqual(records.reminders, []);
});

test("a failed refresh retries the same review without acquiring permission to remind", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: { ...echoJob(), reviewEarlier: true }, host, retryDelaysMs: [0] });
  records.messages = [message("u", "user", "Fix the login")];
  await sidecar.turnEnded(SESSION);
  const generate = host.generate;
  host.generate = async (...args) => {
    host.generate = generate;
    await generate(...args);
    throw new Error("connection lost");
  };
  await sidecar.refresh(SESSION);
  assert.equal(records.prompts.length, 3);
  assert.deepEqual(records.prompts[1], records.prompts[2]);
  assert.equal(records.prompts[2].isRefresh, true);
  assert.deepEqual(records.reminders, ["still open"]);
});

test("a refresh queued during an automatic read runs separately and leaves later turns automatic", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: { ...echoJob(), reviewEarlier: true }, host });
  records.messages = [message("u", "user", "Fix the login")];
  const reading = sidecar.promptDelivered(SESSION, "u");
  void sidecar.refresh(SESSION);
  void sidecar.refresh(SESSION);
  await reading;
  records.messages.push(message("a", "assistant", "The login works"));
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts.map(p => [Boolean(p.isRefresh), p.hasTurnEnded, p.unread.length]), [
    [false, false, 1], [true, false, 0], [false, true, 1],
  ]);
});

test("a turn ending behind a queued refresh still gets its automatic decision", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: { ...echoJob(), reviewEarlier: true }, host });
  const held = Promise.withResolvers();
  const generate = host.generate;
  host.generate = async (...args) => {
    host.generate = generate;
    const answer = await generate(...args);
    await held.promise;
    return answer;
  };
  records.messages = [message("u", "user", "Check the build")];
  const first = sidecar.promptDelivered(SESSION, "u");
  await new Promise(setImmediate);
  void sidecar.refresh(SESSION);
  records.messages.push(message("a", "assistant", "Checking the build"));
  void sidecar.turnEnded(SESSION);
  held.resolve(undefined);
  await first;
  assert.deepEqual(records.prompts.map(p => [p.isRefresh, p.hasTurnEnded, p.unread.length]), [
    [false, false, 1], [true, false, 1], [false, true, 0],
  ]);
  assert.deepEqual(records.reminders, ["still open"]);
});

test("rereading the same request does not reset the reminder limit", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("u", "user", "Check the build")];
  for (const id of ["1", "2"]) {
    sidecar.turnStarted(SESSION);
    records.messages.push(message(id, "assistant", "Checking"));
    await sidecar.turnEnded(SESSION);
  }
  await sidecar.refresh(SESSION);
  sidecar.turnStarted(SESSION);
  records.messages.push(message("3", "assistant", "Checking"));
  await sidecar.turnEnded(SESSION);
  assert.equal(records.reminders.length, 2);
});

test("triggers during a running look become one more look", async () => {
  const release = Promise.withResolvers();
  let calls = 0;
  const { host, records } = fakeHost({
    generate: async () => {
      calls += 1;
      if (calls === 1) await release.promise;
      return "{}";
    },
  });
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "user", "one")];
  const running = sidecar.promptDelivered(SESSION);
  await new Promise(setImmediate);
  records.messages.push(message("2", "assistant", "two"));
  void sidecar.promptDelivered(SESSION);
  void sidecar.promptDelivered(SESSION);
  void sidecar.turnEnded(SESSION);
  release.resolve(undefined);
  await running;
  assert.equal(calls, 2);
});

test("a notice cannot mask a user delivery queued during an update", async () => {
  const { host, records } = fakeHost();
  const generate = host.generate;
  const sidecar = createSidecar({ job: echoJob(), host });
  const request = message("2", "user", "Check the build");
  const notice = message("3", "notice", "Build passed");
  host.generate = async (prompt, signal, sessionID) => {
    host.generate = generate;
    records.messages.push(request, notice);
    void sidecar.promptDelivered(SESSION, request.id);
    void sidecar.promptDelivered(SESSION, notice.id);
    return generate(prompt, signal, sessionID);
  };
  const first = message("1", "user", "Prepare the release");
  records.messages = [first];
  await sidecar.promptDelivered(SESSION, first.id);
  assert.deepEqual(records.prompts.map(prompt => prompt.unread), [[first], [request, notice]]);
});

test("a notice during a failed delivery does not cancel the retry", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [0] });
  const generate = host.generate;
  const request = message("1", "user", "Check the build");
  const notice = message("2", "notice", "Build passed");
  host.generate = async () => {
    host.generate = generate;
    records.messages.push(notice);
    void sidecar.promptDelivered(SESSION, notice.id);
    throw new Error("connection lost");
  };
  records.messages = [request];
  await sidecar.promptDelivered(SESSION, request.id);
  assert.deepEqual(records.logs.map(entry => Object.keys(entry)[0]), ["retry", "report"]);
  assert.deepEqual(records.prompts.map(prompt => prompt.unread), [[request, notice]]);
});

test("a failed turn cannot retry on an automatic notice from a new turn", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [0] });
  const generate = host.generate;
  const result = message("1", "assistant", "I ran the build");
  const notice = message("2", "notice", "Build passed");
  host.generate = async () => {
    host.generate = generate;
    sidecar.turnStarted(SESSION);
    records.messages = [notice];
    void sidecar.promptDelivered(SESSION, notice.id);
    throw new Error("connection lost");
  };
  records.messages = [result];
  await sidecar.turnEnded(SESSION);
  assert.equal(records.prompts.length, 0);
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts.map(prompt => prompt.unread), [[result, notice]]);
});

test("tool steps leave the messages for the end of the turn", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  sidecar.turnStarted(SESSION);
  for (let step = 1; step <= 7; step++) {
    records.messages.push(message(String(step), "assistant", "work"));
    await sidecar.stepEnded(SESSION);
  }
  assert.equal(records.prompts.length, 0);
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts.map((p) => p.unread.length), [7]);
  assert.equal(records.prompts[0].hasTurnEnded, true);
});

test("a failed call leaves its messages unread for the next look", async () => {
  let calls = 0;
  const { host, records } = fakeHost({
    generate: async (prompt) => {
      calls += 1;
      if (calls === 1) throw new Error("model is down");
      records.prompts.push(JSON.parse(prompt));
      return "{}";
    },
  });
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "user", "one")];
  await sidecar.promptDelivered(SESSION);
  assert.match(records.logs[0].problem, /model is down/);
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts[0].unread.map((/** @type {any} */ m) => m.id), ["1"]);
});

test("a failed request survives compaction and merges overlapping messages exactly once", async () => {
  const { host, records } = fakeHost();
  const generate = host.generate;
  host.generate = async () => { throw new Error("model timed out"); };
  const sidecar = createSidecar({ job: echoJob(), host });
  const request = message("1", "user", "Fix the login");
  const result = message("2", "tool", "Tests passed");
  records.messages = [request, result];
  await sidecar.promptDelivered(SESSION, request.id);
  assert.equal(records.states.size, 0);
  host.generate = generate;
  const answer = message("3", "assistant", "Fixed");
  records.messages = [{ ...result, text: "Shortened output" }, answer];
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts[0].unread, [request, result, answer]);
  assert.deepEqual(records.states.get(SESSION).seen, ["1", "2", "3"]);
  const next = message("4", "user", "Update the guide");
  records.messages.push(next);
  await sidecar.promptDelivered(SESSION);
  assert.deepEqual(records.prompts[1].unread, [next]);
});

test("a failed backlog drains oldest first even if the transcript disappears before retry", async () => {
  const { host, records } = fakeHost();
  const generate = host.generate;
  host.generate = async () => "invalid reply";
  const sidecar = createSidecar({ job: echoJob(), host });
  const backlog = ["1", "2", "3"].map((id) => message(id, "tool", "x".repeat(450)));
  records.messages = backlog;
  await sidecar.turnEnded(SESSION);
  assert.equal(records.states.size, 0);
  host.generate = generate;
  sidecar.turnStarted(SESSION);
  const request = message("4", "user", "Continue");
  records.messages = [request];
  await sidecar.promptDelivered(SESSION, request.id);
  assert.deepEqual(records.prompts.map(prompt => prompt.unread), [backlog.slice(0, 2), [backlog[2], request]]);
  assert.deepEqual(records.states.get(SESSION).seen, ["1", "2", "3", "4"]);
  records.messages = [...backlog, request];
  await sidecar.turnStopped(SESSION);
  assert.equal(records.prompts.length, 2);
  assert.deepEqual(records.reminders, []);
});

test("a reply without JSON is a problem, never a reminder", async () => {
  const { host, records } = fakeHost({ generate: async () => "I think all is well." });
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "user", "one")];
  await sidecar.turnEnded(SESSION);
  assert.match(records.logs[0].problem, /expected a JSON object/);
  assert.deepEqual(records.reminders, []);
});

/** Ends one turn per reply, each with one new assistant message. */
async function endTurns(/** @type {object[]} */ replies, /** @type {Partial<import("./sidecar.js").Host>} */ overrides = {}) {
  const queue = replies.map((reply) => JSON.stringify(reply));
  const { host, records } = fakeHost({ generate: async () => queue.shift() ?? "{}", ...overrides });
  const sidecar = createSidecar({ job: echoJob(), host });
  for (let turn = 0; turn < replies.length; turn++) {
    sidecar.turnStarted(SESSION);
    records.messages.push(message(`m${turn}`, "assistant", "stopped"));
    await sidecar.turnEnded(SESSION);
  }
  return records;
}

test("reminders stop after two without progress", async () => {
  assert.equal((await endTurns([{}, {}, {}, {}])).reminders.length, 2);
});

test("progress allows reminders again", async () => {
  const records = await endTurns([{}, {}, {}, { openItems: "b" }]);
  assert.equal(records.reminders.length, 3);
});

test("no reminder when nothing is open", async () => {
  assert.deepEqual((await endTurns([{ isDone: true }])).reminders, []);
});

test("no reminder when the host refuses it", async () => {
  assert.deepEqual((await endTurns([{}], { canRemind: async () => false })).reminders, []);
});

test("a reminder cancelled at submission does not count towards the limit or the log", async () => {
  let calls = 0;
  const records = await endTurns([{}, {}, {}, {}], { remind: async () => ++calls > 1 });
  assert.equal(calls, 3);
  assert.equal(records.logs.filter((entry) => entry.reminder).length, 2);
});

test("an interrupted turn is looked at without a reminder", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "half")];
  await sidecar.turnStopped(SESSION);
  assert.equal(records.prompts.length, 1);
  assert.deepEqual(records.reminders, []);
});

test("no reminder when a new turn started during the look", async () => {
  const release = Promise.withResolvers();
  const { host, records } = fakeHost({
    generate: async () => {
      await release.promise;
      return "{}";
    },
  });
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "stopped")];
  const look = sidecar.turnEnded(SESSION);
  sidecar.turnStarted(SESSION);
  release.resolve(undefined);
  await look;
  assert.deepEqual(records.reminders, []);
});

test("a slow read leaves the next turn's messages for its own final decision", async () => {
  const { host, records } = fakeHost();
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  host.readMessages = async () => {
    reading.resolve(undefined);
    await release.promise;
    return records.messages;
  };
  const sidecar = createSidecar({ job: echoJob(), host });
  const first = sidecar.promptDelivered(SESSION);
  await reading.promise;
  sidecar.turnStarted(SESSION);
  records.messages = [message("1", "assistant", "I left the README unchanged.")];
  void sidecar.turnEnded(SESSION);
  release.resolve(undefined);
  await first;
  assert.deepEqual(records.prompts.map((prompt) => prompt.hasTurnEnded), [true]);
  assert.equal(records.reminders.length, 1);
});

/** A delayed prompt delivery can include the final message of a short turn. */
async function endTurnDuringDelivery() {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  sidecar.turnStarted(SESSION);
  records.messages = [message("1", "assistant", "stopped")];
  void sidecar.promptDelivered(SESSION);
  await sidecar.turnEnded(SESSION);
  return { sidecar, records };
}

test("only a fresh final decision can nudge when delivery already read everything", async () => {
  const { records } = await endTurnDuringDelivery();
  assert.deepEqual(records.prompts.map((p) => p.hasTurnEnded), [false, true]);
  assert.deepEqual(records.prompts[1].unread, []);
  assert.equal(records.prompts[1].earlier[0].text, "stopped");
  assert.equal(records.reminders.length, 1);
});

test("a final no overrides a positive delivery decision without new messages", async () => {
  const { host, records } = fakeHost({ generate: async (prompt) => JSON.stringify({ isDone: JSON.parse(prompt).hasTurnEnded }) });
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "Waiting for the background command.")];
  await sidecar.promptDelivered(SESSION);
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.reminders, []);
});

test("a turn without open work needs no second look at the same messages", async () => {
  const { host, records } = fakeHost();
  host.generate = async (prompt) => {
    records.prompts.push(JSON.parse(prompt));
    return '{"isDone":true}';
  };
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "Finished.")];
  await sidecar.promptDelivered(SESSION);
  await sidecar.turnEnded(SESSION);
  assert.equal(records.prompts.length, 1);
  assert.deepEqual(records.reminders, []);
});

test("a host that cannot accept a reminder needs no second look at the same messages", async () => {
  const { host, records } = fakeHost({ canRemind: async () => false });
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "I have a plan.")];
  await sidecar.promptDelivered(SESSION);
  await sidecar.turnEnded(SESSION);
  assert.equal(records.prompts.length, 1);
  assert.deepEqual(records.reminders, []);
});

test("the repeat limit skips a fresh decision when delivery already read everything", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  for (let turn = 1; turn <= 3; turn++) {
    sidecar.turnStarted(SESSION);
    records.messages.push(message(String(turn), "tool", "Read the file."));
    if (turn === 3) await sidecar.promptDelivered(SESSION);
    await sidecar.turnEnded(SESSION);
  }
  assert.equal(records.reminders.length, 2);
  assert.equal(records.prompts.length, 3);
});

test("a saved decision from another turn never prompts a reminder", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "Old result")];
  await sidecar.promptDelivered(SESSION);
  sidecar.turnStarted(SESSION);
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.reminders, []);
  assert.equal(records.prompts.length, 1);
});

test("incomplete activity after the last complete message blocks a nudge", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "Stopped"), message("2", "tool", "Running", false)];
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.reminders, []);
  assert.deepEqual(records.states.get(SESSION).seen, ["1"]);
});

for (const action of /** @type {const} */ (["promptDelivered", "turnStopped", "stepEnded", "forget"])) {
  test(`${action} invalidates a nudge during the last host check`, async () => {
    const checking = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { host, records } = fakeHost({
      canRemind: async () => {
        checking.resolve(undefined);
        await release.promise;
        return true;
      },
    });
    const sidecar = createSidecar({ job: echoJob(), host });
    records.messages = [message("1", "assistant", "Stopped")];
    const turn = sidecar.turnEnded(SESSION);
    await checking.promise;
    if (action === "promptDelivered") records.messages.push(message("2", "user", "Wait."));
    void sidecar[action](SESSION);
    release.resolve(undefined);
    await turn;
    assert.deepEqual(records.reminders, []);
    if (action === "promptDelivered") assert.deepEqual(records.states.get(SESSION).seen, ["1", "2"]);
  });
}

test("a later trigger does not remind again about the same turn", async () => {
  const { sidecar, records } = await endTurnDuringDelivery();
  await sidecar.promptDelivered(SESSION);
  assert.equal(records.reminders.length, 1);
});

test("a retry that also serves a queued turn end gets one final decision", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [0] });
  const generate = host.generate;
  host.generate = async () => {
    host.generate = generate;
    void sidecar.turnEnded(SESSION);
    throw new Error("connection lost");
  };
  records.messages = [message("1", "assistant", "Stopped.")];
  await sidecar.promptDelivered(SESSION);
  assert.equal(records.reminders.length, 1);
  assert.equal(records.prompts.length, 1);
  assert.equal(records.prompts[0].hasTurnEnded, true);
});

test("a turn end that arrives before the last retry gets its own retries", async () => {
  const { host, records } = flakyHost(3);
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [0, 0] });
  const log = host.log;
  host.log = (id, entry) => {
    log(id, entry);
    if (records.logs.length === 2) void sidecar.turnEnded(id);
  };
  records.messages = [message("1", "assistant", "Stopped.")];
  await sidecar.promptDelivered(SESSION);
  assert.equal(records.reminders.length, 1);
  assert.deepEqual(records.logs.map((entry) => Object.keys(entry)[0]), ["retry", "retry", "retry", "report", "reminder"]);
});

test("a changing selection cannot reset the limit for the same open list", async () => {
  const job = echoJob();
  const { host, records } = fakeHost();
  const apply = job.applyReply;
  job.applyReply = (data, reply) => ({ ...apply(data, reply), reminder: `task ${data.replies.length}` });
  const sidecar = createSidecar({ job, host });
  for (let i = 1; i <= 3; i++) {
    sidecar.turnStarted(SESSION);
    records.messages.push(message(String(i), "tool", "work"));
    await sidecar.turnEnded(SESSION);
  }
  assert.deepEqual(records.reminders, ["task 0", "task 1"]);
});

test("unread messages over the budget go to the model in batches, oldest first", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = ["1", "2", "3"].map((id) => message(id, "assistant", "x".repeat(450)));
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.prompts.map((p) => p.unread.map((/** @type {any} */ m) => m.id)), [["1", "2"], ["3"]]);
  assert.deepEqual(records.prompts.map((p) => p.hasTurnEnded), [false, true]);
  assert.equal(records.reminders.length, 1);
});

test("a trigger that arrives as the last look finishes still gets its look", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  /** @type {Promise<void>[]} */
  const late = [];
  for (let depth = 0; depth < 6; depth++) {
    const id = `depth-${depth}`;
    records.messages = [message(id, "assistant", "stopped")];
    host.log = (_id, entry) => {
      if (!entry.report || late.length > depth) return;
      let turn = Promise.resolve();
      for (let i = 0; i < depth; i++) turn = turn.then(() => {});
      late.push(turn.then(() => sidecar.turnEnded(id)));
    };
    await sidecar.promptDelivered(id);
    await Promise.all(late);
    await new Promise(setImmediate);
    assert.equal(records.reminders.length, depth + 1, `${depth} microtasks after the look`);
  }
});

/** Ends a turn without a reminder of its own, then ends the turn that the reminder started. */
async function answerReminder(/** @type {import("./sidecar.js").Message[]} */ answer) {
  const { host, records } = fakeHost();
  const replies = [{ openItems: "a b" }, { openItems: "b" }];
  host.generate = async () => JSON.stringify(replies.shift() ?? { openItems: "b" });
  const sidecar = createSidecar({ job: echoJob(), host });
  sidecar.turnStarted(SESSION);
  records.messages = [message("1", "assistant", "stopped")];
  await sidecar.turnEnded(SESSION);
  sidecar.turnStarted(SESSION);
  records.messages.push(message("2", "reminder", "still open"), ...answer);
  await sidecar.turnEnded(SESSION);
  return { sidecar, records };
}

test("an answer in words settles what is still open, even when it closed something", async () => {
  const { sidecar, records } = await answerReminder([message("3", "assistant", "a is done, b waits for a run")]);
  assert.equal(records.reminders.length, 1);
  sidecar.turnStarted(SESSION);
  records.messages.push(message("4", "notice", "another run finished"), message("5", "assistant", "still waiting"));
  await sidecar.turnEnded(SESSION);
  assert.equal(records.reminders.length, 1);
});

test("an answer that did work can get another reminder", async () => {
  const { records } = await answerReminder([message("3", "tool", "edit a.js"), message("4", "assistant", "a is done")]);
  assert.equal(records.reminders.length, 2);
});

test("a reminder in a failed batch cannot silence a new user request", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  const generate = host.generate;
  host.generate = async () => "invalid reply";
  records.messages = [message("1", "reminder", "Still open"), message("2", "assistant", "Waiting")];
  await sidecar.turnEnded(SESSION);
  host.generate = generate;
  sidecar.turnStarted(SESSION);
  records.messages = [message("3", "user", "Check the build"), message("4", "assistant", "I will check")];
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.reminders, ["still open"]);
});

test("a tool from before a reminder cannot count as work done in response", async () => {
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "tool", "Build passed"), message("2", "reminder", "Still open"), message("3", "assistant", "Waiting")];
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.reminders, []);
});

test("a stopped sidecar drops the look it is in, and starts no other", async () => {
  const controller = new AbortController();
  const { host, records } = fakeHost({
    generate: async () => {
      controller.abort();
      return "{}";
    },
  });
  const sidecar = createSidecar({ job: echoJob(), host, signal: controller.signal });
  records.messages = [message("1", "user", "one")];
  await sidecar.turnEnded(SESSION);
  assert.equal(records.states.size, 0);
  assert.deepEqual(records.logs, []);
  assert.deepEqual(records.reminders, []);
  host.generate = async () => assert.fail("looked after the stop");
  await sidecar.promptDelivered(SESSION);
});

/** A host whose model fails `count` times and then works. */
function flakyHost(/** @type {number} */ count) {
  let calls = 0;
  return fakeHost({
    generate: async () => {
      calls += 1;
      if (calls <= count) throw new Error("connection lost");
      return "{}";
    },
  });
}

test("a failed look is tried again, and one that recovers is no problem", async () => {
  const { host, records } = flakyHost(2);
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [0, 0] });
  records.messages = [message("1", "assistant", "stopped")];
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.logs.map((entry) => Object.keys(entry)[0]), ["retry", "retry", "report", "reminder"]);
});

test("a host without Node's timers waits with its own", async () => {
  /** @type {number[]} */
  const waits = [];
  const { host, records } = flakyHost(2);
  host.sleep = async (ms) => void waits.push(ms);
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [2_000, 10_000] });
  records.messages = [message("1", "user", "one")];
  await sidecar.promptDelivered(SESSION);
  assert.deepEqual(waits, [2_000, 10_000]);
  assert.equal(records.states.size, 1);
});

test("the loop imports nothing from Node, so it also runs where Node is absent", () => {
  for (const file of ["sidecar.js", "transcript.js", "json-reply.js"]) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /from "node:/, file);
  }
});

test("a look that keeps failing becomes one problem", async () => {
  const { host, records } = flakyHost(9);
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [0, 0] });
  records.messages = [message("1", "assistant", "stopped")];
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.logs.map((entry) => Object.keys(entry)[0]), ["retry", "retry", "problem"]);
});

test("a stopped sidecar does not wait for the next try", async () => {
  const controller = new AbortController();
  const { host, records } = flakyHost(9);
  const sidecar = createSidecar({ job: echoJob(), host, signal: controller.signal, retryDelaysMs: [60_000] });
  records.messages = [message("1", "assistant", "stopped")];
  const look = sidecar.turnEnded(SESSION);
  await new Promise(setImmediate);
  controller.abort();
  await look;
});

test("reading the conversation and generating a reply share the same deadline", async (t) => {
  const { host, records } = fakeHost();
  const read = t.mock.method(host, "readMessages");
  const generate = t.mock.method(host, "generate");
  const timeout = { ms: 540_000, problem: "Update timed out." };
  const sidecar = createSidecar({ job: echoJob(), host, timeout });
  records.messages = [message("1", "user", "one")];
  await sidecar.refresh(SESSION);
  assert.equal(read.mock.calls[0].arguments[1], generate.mock.calls[0].arguments[1]);
});

test("a transport retry has only the time left from the first attempt", async (t) => {
  const { host, records } = flakyHost(1);
  const timeout = { ms: 540_000, problem: "Update timed out after 9 minutes." };
  const deadline = Promise.withResolvers();
  /** @type {number[]} */
  const waits = [];
  host.sleep = async (ms) => {
    waits.push(ms);
    if (ms === timeout.ms) await deadline.promise;
  };
  const sidecar = createSidecar({ job: echoJob(), host, timeout, retryDelaysMs: [0, 0] });
  records.messages = [message("1", "user", "one")];
  const retry = Promise.withResolvers();
  const generate = t.mock.method(host, "generate");
  generate.mock.mockImplementationOnce(async (_prompt, signal) => {
    retry.resolve(undefined);
    await once(signal, "abort");
    throw new Error("interrupted");
  }, 1);
  const look = sidecar.promptDelivered(SESSION);
  await retry.promise;
  assert.equal(generate.mock.callCount(), 2);
  deadline.resolve(undefined);
  await look;
  assert.deepEqual(waits, [timeout.ms, 0]);
  assert.equal(records.logs[1].problem, timeout.problem);
  assert.equal(records.states.size, 0);
});

test("a turn ending during a timed out delivery still reads the missing request and the result once", async () => {
  const deadline = Promise.withResolvers();
  const { host, records } = fakeHost();
  host.sleep = () => (generate === host.generate ? new Promise(() => {}) : deadline.promise);
  const timeout = { ms: 540_000, problem: "Update timed out after 9 minutes." };
  const sidecar = createSidecar({ job: echoJob(), host, timeout });
  const request = message("1", "user", "Check the build");
  const result = message("2", "assistant", "Build passed");
  const generate = host.generate;
  host.generate = async (_prompt, signal) => {
    host.generate = generate;
    records.messages = [result];
    void sidecar.turnEnded(SESSION);
    void sidecar.promptDelivered(SESSION, "notice");
    deadline.resolve(undefined);
    await once(signal, "abort");
    throw new Error("interrupted");
  };
  records.messages = [request];
  await sidecar.promptDelivered(SESSION, request.id);
  assert.equal(records.logs[0].problem, timeout.problem);
  assert.deepEqual(records.prompts.map(prompt => prompt.unread), [[request, result]]);
  assert.deepEqual(records.states.get(SESSION).seen, ["1", "2"]);
});

test("forgetting a session ends its retry delay immediately", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { host, records } = flakyHost(1);
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [10_000] });
  records.messages = [message("1", "user", "one")];
  let finished = false;
  const look = sidecar.promptDelivered(SESSION).then(() => { finished = true; });
  await new Promise(setImmediate);
  sidecar.forget(SESSION);
  await new Promise(setImmediate);
  assert.equal(finished, true);
  await look;
  assert.equal(records.logs.length, 1);
  assert.equal(records.states.size, 0);
});

test("a reminder that could not be sent is tried again", async () => {
  const { host, records } = fakeHost();
  const send = host.remind;
  let calls = 0;
  host.remind = async (...input) => {
    calls += 1;
    if (calls === 1) throw new Error("connection lost");
    return send?.(...input) ?? false;
  };
  const sidecar = createSidecar({ job: echoJob(), host, retryDelaysMs: [0] });
  records.messages = [message("1", "assistant", "stopped")];
  await sidecar.turnEnded(SESSION);
  assert.equal(records.reminders.length, 1);
});

test("even a long step waits for a new request or the end of the turn", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { host, records } = fakeHost();
  const sidecar = createSidecar({ job: echoJob(), host });
  sidecar.turnStarted(SESSION);
  const endStep = async (/** @type {string} */ id) => {
    records.messages.push(message(id, "tool", "edit"));
    await sidecar.stepEnded(SESSION);
    return records.logs.length;
  };
  assert.equal(await endStep("1"), 0);
  assert.equal(await endStep("2"), 0);
  t.mock.timers.tick(60_000);
  assert.equal(await endStep("3"), 0);
  records.messages.push(message("4", "user", "Check the tests"));
  await sidecar.promptDelivered(SESSION);
  assert.equal(records.prompts.length, 1);
  assert.equal(records.prompts[0].unread.length, 4);
});

test("a sidecar that stops while it asks whether it may remind sends no reminder", async () => {
  const controller = new AbortController();
  const { host, records } = fakeHost({
    canRemind: async () => {
      controller.abort();
      return true;
    },
  });
  const sidecar = createSidecar({ job: echoJob(), host, signal: controller.signal });
  records.messages = [message("1", "assistant", "stopped")];
  await sidecar.turnEnded(SESSION);
  assert.deepEqual(records.reminders, []);
});

test("an answer in words settles what is open, also when a look read it before the turn ended", async () => {
  const { host, records } = fakeHost();
  const replies = [{ openItems: "a b" }, { openItems: "b" }];
  host.generate = async () => JSON.stringify(replies.shift());
  const sidecar = createSidecar({ job: echoJob(), host });
  sidecar.turnStarted(SESSION);
  records.messages = [message("1", "assistant", "stopped")];
  await sidecar.turnEnded(SESSION);
  sidecar.turnStarted(SESSION);
  records.messages.push(message("2", "reminder", "still open"), message("3", "assistant", "a is done, b waits"));
  await sidecar.promptDelivered(SESSION);
  await sidecar.turnEnded(SESSION);
  assert.equal(records.reminders.length, 1);
  assert.ok(!records.logs.some((entry) => entry.problem));
});

test("a host without reminders still gets its updates and hears nothing else", async () => {
  const { host, records } = fakeHost({ canRemind: undefined, remind: undefined });
  const sidecar = createSidecar({ job: echoJob(), host });
  records.messages = [message("1", "assistant", "stopped")];
  await sidecar.turnEnded(SESSION);
  assert.equal(records.states.get(SESSION).data.replies.length, 1);
  assert.ok(records.logs.every((entry) => !entry.problem && !entry.reminder));
});
