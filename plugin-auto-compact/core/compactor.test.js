import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { createCompactor } from "./compactor.js";
import { readSettings } from "./settings.js";

const MINUTE = 60_000;
const OPUS = { providerID: "anthropic", id: "claude-opus-5-6" };

/** @typedef {import("./compactor.js").Host} Host */
/** @param {{ options?: Record<string, unknown>, session?: object, ttl?: string, compact?: () => Promise<void>, readModel?: Host["readModel"], readRequest?: Host["readRequest"] }} [setup] */
function start({ options = {}, session = {}, ttl, compact, readModel, readRequest } = {}) {
  /** @type {string[]} */
  const compacted = [];
  /** @type {Record<string, unknown>[]} */
  const logged = [];
  const state = { session: { followed: true, model: OPUS, ...session }, subagents: false, window: { context: 432_000 } };
  /** Holds only the next read, so a later turn can overtake it. */
  const reads = {
    /** @type {Promise<void> | undefined} */
    held: undefined,
    release: () => {},
    hold() {
      this.held = new Promise((resolve) => (this.release = resolve));
    },
  };
  const compactor = createCompactor({
    settingsFor: readSettings(options),
    host: {
      readSession: async () => {
        const held = reads.held;
        reads.held = undefined;
        await held;
        return state.session;
      },
      readModel: readModel ?? (async () => ({ window: state.window, ttl })),
      readRequest: readRequest ?? (async () => undefined),
      hasRunningSubagent: async () => state.subagents,
      compact: async (sessionID) => {
        await compact?.();
        compacted.push(sessionID);
      },
      log: (entry) => logged.push(entry),
    },
  });
  /** One turn of a single model call that leaves the context at `size` tokens. @param {number} size */
  const turn = async (size) => {
    compactor.turnStarted("s");
    compactor.stepStarted("s", { model: OPUS, sentAt: Date.now() });
    await compactor.stepEnded("s", { input: 1_000, output: 1_000, reasoning: 0, cache: { read: size - 2_000, write: 0 } });
    await compactor.turnEnded("s");
  };
  /** OpenCode runs a compaction of an idle session as an execution of its own. @param {object} [usage] */
  const compaction = async (usage) => {
    compactor.turnStarted("s");
    await compactor.compactionEnded("s", { reason: "manual", ...usage });
    await compactor.turnEnded("s");
  };
  return { compactor, compacted, logged, state, reads, turn, compaction };
}

/** Lets the promises a timer started settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));
/** @param {number} ms */
const pass = async (ms) => {
  mock.timers.tick(ms);
  await settle();
};

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
});

test("the sidebar follows the scheduled timer and forgets the old size after compaction", async () => {
  const { compactor, turn, compaction } = start();
  await turn(200_000);
  assert.equal(compactor.status("s").idleAt, Date.now() + 4.5 * MINUTE);
  assert.equal(compactor.status("s").size, 200_000);
  assert.equal(compactor.status("other").idleAt, undefined);
  compactor.turnStarted("s");
  assert.equal(compactor.status("s").idleAt, undefined);
  await compaction();
  assert.equal(compactor.status("s").size, undefined);
});

test("a model switch hides the previous model's timer", async () => {
  const { compactor, turn } = start();
  await turn(200_000);
  assert.equal(compactor.status("s", { ...OPUS, id: "another" }).idleAt, undefined);
  assert.equal(compactor.status("s", OPUS).idleAt, Date.now() + 4.5 * MINUTE);
});

test("a turn that ends at the limit is compacted, and a smaller one is not", async () => {
  const { compacted, turn } = start({ options: { idle: false } });
  await turn(299_999);
  assert.deepEqual(compacted, []);
  await turn(300_000);
  assert.deepEqual(compacted, ["s"]);
});

/** @param {ReturnType<typeof start>} app @param {number} size */
async function toolStep({ compactor }, size) {
  const request = { model: OPUS, sentAt: Date.now() };
  const tokens = { input: size - 10_000, output: 1_000, reasoning: 0, cache: { read: 8_000, write: 1_000 } };
  compactor.stepStarted("s", request);
  await compactor.stepEnded("s", tokens);
  await compactor.beforeStep("s", { ...request, tokens });
}

test("a continuation uses the model override, leaves idle timers alone and never duplicates a request", async () => {
  const app = start({ options: { models: { "anthropic/*": { threshold: 200_000 } } } });
  const { compactor, compacted, logged } = app;
  await toolStep(app, 199_999);
  assert.equal(compactor.status("s").idleAt, undefined);
  assert.deepEqual(compacted, []);
  await toolStep(app, 200_000);
  assert.deepEqual(compacted, ["s"]);
  await compactor.turnEnded("s");
  assert.deepEqual(compacted, ["s"]);
  compactor.compactionStarted("s");
  await compactor.compactionEnded("s", { reason: "manual" });
  await toolStep(app, 45_000);
  assert.deepEqual(compacted, ["s"]);
  assert.deepEqual(logged.map(({ event, trigger }) => [event, trigger]), [
    ["compacted", "step"], ["resumed", undefined],
  ]);
});

test("a mid-turn check respects session ownership, model switches and running subagents", async () => {
  for (const session of [{ followed: false }, { model: { ...OPUS, id: "other" } }]) {
    const app = start({ session });
    await toolStep(app, 310_000);
    assert.deepEqual(app.compacted, []);
  }
  const app = start({ options: { waitForSubagents: true } });
  app.state.subagents = true;
  await toolStep(app, 310_000);
  assert.deepEqual(app.compacted, []);
  app.state.subagents = false;
  await toolStep(app, 311_000);
  assert.deepEqual(app.compacted, ["s"]);
});

test("an intervening compaction, account change or new turn cancels a pending step check", async () => {
  for (const cancel of /** @type {const} */ (["compactionStarted", "turnStarted", "forget", "dispose", "accountChanged"])) {
    const app = start();
    app.reads.hold();
    const checking = toolStep(app, 310_000);
    await settle();
    if (cancel === "accountChanged") app.compactor.accountChanged(OPUS.providerID);
    else app.compactor[cancel]("s");
    app.reads.release();
    await checking;
    assert.deepEqual(app.compacted, []);
  }
});

test("a failed compaction releases the next step without a second request at turn end", async () => {
  const app = start();
  await toolStep(app, 310_000);
  app.compactor.compactionStarted("s");
  await app.compactor.compactionFailed("s", "summary failed", "manual");
  await app.compactor.turnEnded("s");
  assert.deepEqual(app.compacted, ["s"]);
  await toolStep(app, 320_000);
  assert.deepEqual(app.compacted, ["s", "s"]);
});

test("the end of a compaction is not a turn end that compacts again", async () => {
  const { compacted, turn, compaction } = start();
  await turn(310_000);
  await compaction();
  await pass(60 * MINUTE);
  assert.deepEqual(compacted, ["s"]);
});

test("a session this plugin does not follow is left alone", async () => {
  const { compacted, turn } = start({ session: { followed: false } });
  await turn(400_000);
  assert.deepEqual(compacted, []);
});

test("a session that waits for a subagent is compacted, at the end of its turn and when idle", async () => {
  for (const size of [310_000, 200_000]) {
    const { compacted, state, turn } = start();
    state.subagents = true;
    await turn(size);
    await pass(4.5 * MINUTE);
    assert.deepEqual(compacted, ["s"]);
  }
});

test("waitForSubagents holds the compaction back until the subagents are done", async () => {
  const { compacted, state, turn } = start({ options: { waitForSubagents: true } });
  state.subagents = true;
  await turn(310_000);
  await pass(5 * MINUTE);
  assert.deepEqual(compacted, []);
  state.subagents = false;
  await turn(311_000);
  assert.deepEqual(compacted, ["s"]);
});

test("an idle session is compacted at 90% of the cache lifetime", async () => {
  const { compacted, turn } = start();
  await turn(150_000);
  await pass(4.4 * MINUTE);
  assert.deepEqual(compacted, []);
  await pass(0.1 * MINUTE);
  assert.deepEqual(compacted, ["s"]);
});

test("the idle time follows the configured cache lifetime", async () => {
  const { compacted, turn } = start({ ttl: "1h" });
  await turn(200_000);
  await pass(53 * MINUTE);
  assert.deepEqual(compacted, []);
  await pass(MINUTE);
  assert.deepEqual(compacted, ["s"]);
});

test("the idle share changes eligibility without changing the timer", async () => {
  const { compactor, compacted, turn } = start({ options: { idle: { min: 40_000, share: "30%" } }, ttl: "1h" });
  await turn(129_599);
  assert.equal(compactor.status("s").idleAt, undefined);
  await turn(129_600);
  assert.equal(compactor.status("s").idleAt, Date.now() + 54 * MINUTE);
  await pass(54 * MINUTE);
  assert.deepEqual(compacted, ["s"]);
});

test("a larger window can put a waiting session below its idle share", async () => {
  const { compacted, state, turn } = start({ options: { idle: { min: 40_000, share: "30%" } } });
  state.window.context = 272_000;
  await turn(90_000);
  state.window.context = 400_000;
  await pass(4.5 * MINUTE);
  assert.deepEqual(compacted, []);
});

test("a fixed idle minimum needs no second catalogue lookup", async (t) => {
  const readModel = t.mock.fn(async () => ({ window: { context: 432_000 } }));
  const { compacted, turn } = start({ readModel });
  await turn(200_000);
  await pass(4.5 * MINUTE);
  assert.deepEqual(compacted, ["s"]);
  assert.equal(readModel.mock.callCount(), 1);
});

test("a change of account retires the previous account's timer", async () => {
  const { compactor, compacted, turn } = start();
  await turn(200_000);
  compactor.accountChanged("openai");
  assert.ok(compactor.status("s").idleAt);
  compactor.accountChanged("anthropic");
  assert.equal(compactor.status("s").idleAt, undefined);
  await pass(5 * MINUTE);
  assert.deepEqual(compacted, []);
});

test("a reply from the previous account cannot compact until a new request starts", async () => {
  for (const input of [200_000, 310_000]) {
    const { compactor, compacted, turn } = start();
    compactor.stepStarted("s", { model: OPUS, sentAt: Date.now() });
    compactor.accountChanged("anthropic");
    await compactor.stepEnded("s", { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
    await compactor.turnEnded("s");
    assert.equal(compactor.status("s").idleAt, undefined);
    await pass(5 * MINUTE);
    assert.deepEqual(compacted, []);
    await turn(input);
    await pass(4.5 * MINUTE);
    assert.deepEqual(compacted, ["s"]);
  }
});

test("a switch during the model lookup discards the previous account's turn", async () => {
  const pending = Promise.withResolvers();
  const { compactor, compacted, turn } = start({ readModel: () => pending.promise });
  const ending = turn(310_000);
  await settle();
  compactor.accountChanged("anthropic");
  pending.resolve({ window: { context: 400_000 } });
  await ending;
  assert.deepEqual(compacted, []);
  await turn(310_000);
  assert.deepEqual(compacted, ["s"]);
});

test("a switch invalidates recovery of a request started before the reload only for that provider", async () => {
  for (const provider of ["anthropic", "openai"]) {
    const pending = Promise.withResolvers();
    const { compactor, compacted } = start({ readRequest: () => pending.promise });
    await compactor.stepEnded("s", { input: 200_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, "reply");
    const ending = compactor.turnEnded("s");
    compactor.accountChanged(provider);
    pending.resolve({ model: OPUS, sentAt: Date.now() });
    await ending;
    await pass(4.5 * MINUTE);
    assert.deepEqual(compacted, provider === "anthropic" ? [] : ["s"]);
  }
});

test("the cache lifetime counts from when the request was sent, not from when the turn ended", async () => {
  const { compactor, compacted } = start();
  compactor.stepStarted("s", { model: OPUS, sentAt: Date.now() });
  mock.timers.tick(3 * MINUTE);
  await compactor.stepEnded("s", { input: 200_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
  await compactor.turnEnded("s");
  await pass(1.5 * MINUTE);
  assert.deepEqual(compacted, ["s"]);
});

test("an idle session below the minimum is left alone", async () => {
  const { compacted, turn } = start();
  await turn(149_999);
  await pass(10 * MINUTE);
  assert.deepEqual(compacted, []);
});

test("a new turn cancels the idle compaction", async () => {
  const { compactor, compacted, turn } = start();
  await turn(200_000);
  await pass(4 * MINUTE);
  compactor.turnStarted("s");
  await pass(10 * MINUTE);
  assert.deepEqual(compacted, []);
});

test("a turn that starts while its session is read cancels the idle compaction", async () => {
  const { compactor, compacted } = start();
  compactor.stepStarted("s", { model: OPUS, sentAt: Date.now() });
  await compactor.stepEnded("s", { input: 200_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
  const ending = compactor.turnEnded("s");
  compactor.turnStarted("s");
  await ending;
  await pass(10 * MINUTE);
  assert.deepEqual(compacted, []);
});

test("an idle check that a whole new turn overtakes leaves the wait to that turn", async () => {
  const { compacted, turn, reads } = start();
  await turn(200_000);
  reads.hold();
  await pass(4.5 * MINUTE);
  await turn(200_000);
  reads.release();
  await settle();
  assert.deepEqual(compacted, []);
  await pass(4.5 * MINUTE);
  assert.deepEqual(compacted, ["s"]);
});

test("a provider with an unknown cache lifetime gets no idle compaction", async () => {
  const { compactor, compacted } = start();
  compactor.stepStarted("s", { model: { providerID: "koishi", id: "qwen" }, sentAt: Date.now() });
  await compactor.stepEnded("s", { input: 200_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } });
  await compactor.turnEnded("s");
  await pass(24 * 60 * MINUTE);
  assert.deepEqual(compacted, []);
});

test("a session archived or moved to another model while idle is left alone", async () => {
  for (const change of [{ followed: false }, { model: { providerID: "openai", id: "gpt-6.2-sol" } }]) {
    const { compacted, state, turn } = start();
    await turn(200_000);
    Object.assign(state.session, change);
    await pass(5 * MINUTE);
    assert.deepEqual(compacted, []);
  }
});

test("a timer that fires after the cache expired does nothing, as after the machine slept", async () => {
  const { compacted, turn } = start();
  await turn(200_000);
  mock.timers.setTime(1_000_000 + 60 * MINUTE);
  await settle();
  assert.deepEqual(compacted, []);
});

test("a turn end that is overtaken by a whole new turn compacts nothing for the old one", async () => {
  const { compacted, turn, reads } = start();
  reads.hold();
  const overtaken = turn(310_000);
  await settle();
  await turn(100_000);
  reads.release();
  await overtaken;
  assert.deepEqual(compacted, []);
});

test("a cache that expires while the session is read is not compacted", async () => {
  const { compacted, turn, reads } = start();
  await turn(200_000);
  reads.hold();
  await pass(4.5 * MINUTE);
  await pass(MINUTE);
  reads.release();
  await settle();
  assert.deepEqual(compacted, []);
});

test("a failed request to compact is logged and does not throw", async () => {
  const { logged, turn } = start({ compact: async () => Promise.reject(new Error("no such session")) });
  await turn(310_000);
  assert.deepEqual(logged, [
    { event: "failed", sessionID: "s", trigger: "turn-end", size: 310_000, error: "Error: no such session" },
  ]);
});

test("a compaction that fails is logged, and the next one is not taken for it", async () => {
  const { compactor, compacted, logged, turn, compaction } = start();
  await turn(310_000);
  compactor.turnStarted("s");
  await compactor.compactionFailed("s", "the summary was empty");
  await compactor.turnEnded("s");
  assert.deepEqual(compacted, ["s"]);
  await compaction();
  assert.deepEqual(logged.map(({ event, trigger }) => [event, trigger]), [
    ["failed", "turn-end"],
    ["compacted", "manual"],
  ]);
});

test("the log tells what started a compaction, what it cost, and the size before and after", async () => {
  const { logged, turn, compaction } = start();
  const tokens = { input: 4, output: 900, reasoning: 0, cache: { read: 309_000, write: 100 } };
  await turn(310_000);
  await compaction({ cost: 0.12, tokens });
  await turn(45_000);
  await turn(46_000);
  assert.deepEqual(logged, [
    { event: "compacted", sessionID: "s", trigger: "turn-end", model: "anthropic/claude-opus-5-6", size: 310_000, cost: 0.12, tokens },
    { event: "resumed", sessionID: "s", size: 45_000 },
  ]);
});

test("a compaction this plugin did not ask for is logged as mid-turn or manual", async () => {
  const { compactor, logged, turn, compaction } = start();
  await turn(100_000);
  await compactor.compactionEnded("s", { reason: "auto" });
  await turn(40_000);
  await compaction();
  assert.deepEqual(logged.map(({ trigger }) => trigger).filter(Boolean), ["mid-turn", "manual"]);
});

test("dispose stops every idle timer", async () => {
  const { compactor, compacted, turn } = start();
  await turn(200_000);
  compactor.dispose();
  await pass(10 * MINUTE);
  assert.deepEqual(compacted, []);
});

test("manual and native compactions without a tracked turn log usage without inventing a size", async () => {
  const { compactor, logged, turn } = start();
  await compactor.compactionEnded("s", { reason: "manual", cost: 0.1 });
  await turn(40_000);
  await compactor.compactionEnded("other", { reason: "auto", cost: 0.2 });
  await compactor.compactionFailed("unknown", "too long", "auto");
  assert.deepEqual(logged, [
    { event: "compacted", sessionID: "s", trigger: "manual", model: "anthropic/claude-opus-5-6", cost: 0.1 },
    { event: "resumed", sessionID: "s", size: 40_000 },
    { event: "compacted", sessionID: "other", trigger: "mid-turn", model: "anthropic/claude-opus-5-6", cost: 0.2 },
    { event: "failed", sessionID: "unknown", trigger: "mid-turn", error: "too long" },
  ]);
});

test("untracked compactions in another location stay out of the log", async () => {
  const { compactor, logged } = start({ session: { followed: false } });
  await compactor.compactionEnded("s", { reason: "auto" });
  await compactor.compactionFailed("s", "too long", "manual");
  assert.deepEqual(logged, []);
});

test("dispose stops a turn end that still reads its session", async () => {
  for (const size of [310_000, 200_000]) {
    const { compactor, compacted, turn, reads } = start();
    reads.hold();
    const ending = turn(size);
    await settle();
    compactor.dispose();
    reads.release();
    await ending;
    await pass(4.5 * MINUTE);
    assert.deepEqual(compacted, []);
  }
});

test("dispose stops an idle check that still reads its session", async () => {
  const { compactor, compacted, turn, reads } = start();
  await turn(200_000);
  reads.hold();
  await pass(4.5 * MINUTE);
  compactor.dispose();
  reads.release();
  await settle();
  assert.deepEqual(compacted, []);
});
