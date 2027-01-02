import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import plugin from "./index.ts";

// The plugin writes its log below the home folder.
const home = mkdtempSync(join(tmpdir(), "auto-compact-"));
process.env.HOME = process.env.USERPROFILE = home;
after(() => rmSync(home, { recursive: true }));

const model = { providerID: "anthropic", id: "claude-opus-5-6" };
const models = { data: [{ ...model, limit: { context: 432_000 }, settings: {} }] };

/** A turn of session `s` that ends at 400k tokens, as OpenCode reports it. */
const largeTurn = [
  { type: "session.execution.started", data: { sessionID: "s" } },
  { type: "session.step.started", data: { sessionID: "s", model, started: Date.now() } },
  {
    type: "session.step.ended",
    data: { sessionID: "s", tokens: { input: 400_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
  },
  { type: "session.execution.succeeded", data: { sessionID: "s" } },
];

/**
 * The parts of OpenCode's plugin context that the plugin calls.
 * @param {{ subscribe: () => AsyncIterable<object>, readModels?: () => Promise<object>, compact: (sessionID: string) => void }} parts
 */
function fakeContext({ subscribe, readModels = async () => models, compact }) {
  return /** @type {any} */ ({
    options: {},
    rpc: { register: async () => ({ events: { emit: async () => {} } }) },
    location: { directory: "/work" },
    event: { subscribe },
    provider: { list: async () => ({ data: [{ id: "openai" }, { id: "anthropic" }] }) },
    model: { list: readModels },
    session: {
      hook: async () => {},
      get: async () => ({ time: {}, location: { directory: "/work" }, model }),
      list: async () => ({ data: [] }),
      compact: async (/** @type {{ sessionID: string }} */ { sessionID }) => compact(sessionID),
    },
  });
}

/** Lets the pending promises settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

function isolatedLog(t) {
  const directory = mkdtempSync(join(tmpdir(), "auto-compact-log-"));
  process.env.HOME = process.env.USERPROFILE = directory;
  t.after(() => {
    process.env.HOME = process.env.USERPROFILE = home;
    rmSync(directory, { recursive: true });
  });
  return join(directory, ".opencode", "auto-compact", "log.jsonl");
}

test("a long turn compacts before the next request even when the step event arrives late", async t => {
  const compact = t.mock.fn();
  const hooks = {};
  const steps = [113_123, 201_718, 244_148, 343_033, 358_364, 360_687];
  let reply;
  const ctx = fakeContext({
    compact,
    readModels: async () => ({ data: [{ ...model, limit: { context: 400_000 } }] }),
    async *subscribe() {
      yield largeTurn[0];
      for (const size of steps) {
        yield largeTurn[1];
        reply = {
          type: "assistant", model, id: `reply-${size}`, content: [], time: { created: size, completed: size + 1 },
          finish: "tool-calls", tokens: { input: size - 101_000, output: 1_000, reasoning: 0, cache: { read: 100_000, write: 0 } },
        };
        await hooks["experimental.step"]({ sessionID: "s", first: false });
        yield { type: "session.step.ended", data: { sessionID: "s", assistantMessageID: reply.id, tokens: reply.tokens } };
        if (compact.mock.callCount()) break;
      }
    },
  });
  ctx.session.hook = async (name, hook) => { hooks[name] = hook; };
  ctx.session.context = async () => [reply];
  ctx.session.get = async () => ({ time: { busy: 1 }, location: ctx.location, model });
  ctx.options = { sidebar: true };
  const register = t.mock.method(ctx.rpc, "register");
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  const status = () => register.mock.calls[0].arguments[1].status({ sessionID: "s" });
  assert.deepEqual(compact.mock.calls.map(call => call.arguments), [["s"]]);
  assert.equal((await status()).size, 343_033);
  assert.equal((await status()).compacting, true);
  await hooks["experimental.step"]({ sessionID: "s", first: false });
  assert.equal(compact.mock.callCount(), 1);
});

test("the step hook skips a fresh turn and never reuses a reply from before a checkpoint", async t => {
  const hooks = {};
  const compact = t.mock.fn();
  const ctx = fakeContext({ compact, async *subscribe() { yield* largeTurn.slice(0, 3); } });
  ctx.session.hook = async (name, hook) => { hooks[name] = hook; };
  const reply = { type: "assistant", model, tokens: largeTurn[2].data.tokens, time: { created: 1, completed: 2 } };
  ctx.session.context = t.mock.fn(async () => [reply, { type: "compaction", status: "completed" }]);
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  const step = first => hooks["experimental.step"]({ sessionID: "s", first });
  await step(true);
  assert.equal(ctx.session.context.mock.callCount(), 0);
  await step(false);
  assert.equal(compact.mock.callCount(), 0);
});

test("only new local tool text counts towards the next step, even across a plugin reload", async t => {
  const hooks = {};
  const compact = t.mock.fn();
  const ctx = fakeContext({ compact, async *subscribe() {} });
  ctx.session.hook = async (name, hook) => { hooks[name] = hook; };
  const tool = length => ({
    type: "tool", state: { status: "completed", content: [{ type: "text", text: "x".repeat(length) }] },
  });
  const reply = {
    type: "assistant", model, time: { created: 1, completed: 2 },
    tokens: { input: 298_000, output: 1_000, reasoning: 0, cache: { read: 0, write: 0 } },
    content: [{ ...tool(4_000), executed: true }, tool(3_996)],
  };
  ctx.session.context = async () => [{ ...reply, content: [tool(4_000)] }, reply];
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  const step = () => hooks["experimental.step"]({ sessionID: "s", first: false });
  await step();
  assert.equal(compact.mock.callCount(), 0);
  reply.content.push(tool(4));
  await step();
  assert.equal(compact.mock.callCount(), 1);
});

test("a step check leaves a staged revert alone and a failed read lets the turn continue", async t => {
  const log = isolatedLog(t);
  const hooks = {};
  const compact = t.mock.fn();
  const ctx = fakeContext({ compact, async *subscribe() {} });
  ctx.session.hook = async (name, hook) => { hooks[name] = hook; };
  const session = { location: ctx.location, model, time: { busy: 1 }, revert: { messageID: "earlier" } };
  ctx.session.get = async () => session;
  const reply = { type: "assistant", model, time: { created: 1, completed: 2 }, tokens: largeTurn[2].data.tokens, content: [] };
  ctx.session.context = async () => [reply];
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  const step = () => hooks["experimental.step"]({ sessionID: "s", first: false });
  await step();
  assert.equal(compact.mock.callCount(), 0);
  delete session.revert;
  ctx.session.context = async () => { throw new Error("private transcript"); };
  await step();
  assert.equal(compact.mock.callCount(), 0);
  const logged = readFileSync(log, "utf8");
  assert.match(logged, /step check/);
  assert.doesNotMatch(logged, /private transcript/);
  ctx.session.context = async () => [reply];
  await step();
  assert.equal(compact.mock.callCount(), 1);
});

test("a subscription matches the provider name and uses its integration for account changes", async (t) => {
  const ctx = fakeContext({ async *subscribe() {}, compact: t.mock.fn() });
  ctx.options = { sidebar: true, subscriptions: { "*/claude-*": { threshold: 100_000 } } };
  ctx.provider.list = async () => ({ data: [{ id: "anthropic", integrationID: "plan" }] });
  let method = "oauth";
  const change = Promise.withResolvers();
  ctx.event.subscribe = async function* ({ types }) {
    if (!types.includes("credential.switched")) return;
    await change.promise;
    yield { type: "credential.switched", data: { integrationID: "plan" } };
  };
  ctx.integration = { connection: { active: async id => id === "plan" ? { type: "credential", method } : undefined } };
  ctx.model.reload = t.mock.fn();
  const register = t.mock.method(ctx.rpc, "register");
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  const status = () => register.mock.calls[0].arguments[1].status({ sessionID: "s" });
  assert.equal((await status()).limit, 100_000);
  method = "key";
  change.resolve();
  await settle();
  assert.equal((await status()).limit, 300_000);
});

test("a switch during startup is seen and a failed model reload can retry", async (t) => {
  isolatedLog(t);
  const ctx = fakeContext({ async *subscribe() {}, compact: t.mock.fn() });
  ctx.options = { sidebar: true, subscriptions: { "anthropic/*": { threshold: 100_000, input: 400_000 } } };
  let method = "oauth";
  const events = new EventTarget();
  const next = () => new Promise(resolve => events.addEventListener("switch", resolve, { once: true }));
  ctx.event.subscribe = async function* ({ types }) {
    if (!types.includes("credential.switched")) return;
    for (const type of ["credential.switched", "credential.updated"]) {
      await next();
      yield { type, data: { integrationID: "anthropic" } };
    }
  };
  ctx.integration = { connection: { active: async () => ({ type: "credential", method }) } };
  ctx.model.transform = async () => {
    method = "key";
    events.dispatchEvent(new Event("switch"));
  };
  let fail = true;
  ctx.model.reload = t.mock.fn(async () => {
    if (fail) throw new Error("unavailable");
  });
  const register = t.mock.method(ctx.rpc, "register");
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  assert.equal(ctx.model.reload.mock.callCount(), 1);
  fail = false;
  events.dispatchEvent(new Event("switch"));
  await settle();
  assert.equal(ctx.model.reload.mock.callCount(), 2);
  const { status } = register.mock.calls[0].arguments[1];
  assert.equal((await status({ sessionID: "s" })).limit, 300_000);
});

test("switching accounts changes both limits, even for the same model and session", async (t) => {
  const ctx = fakeContext({ async *subscribe() {}, compact: t.mock.fn() });
  const astra = { providerID: "openai", id: "gpt-6.3-astra-fast" };
  ctx.options = {
    sidebar: true,
    idle: { min: 40_000, share: "30%" },
    models: { "openai/gpt-6.3-astra*": { input: 272_000, threshold: 220_000 } },
    subscriptions: { "openai/gpt-6.3-astra*": { input: 400_000, threshold: "75%" } },
  };
  let method = "oauth";
  ctx.integration = { connection: { active: async () => ({ type: "credential", method }) } };
  const changes = Promise.withResolvers();
  ctx.event.subscribe = async function* ({ types }) {
    if (!types.includes("credential.switched")) return;
    await changes.promise;
    yield { type: "credential.switched", data: { integrationID: "openai" } };
  };
  ctx.session.get = async () => ({ location: ctx.location, model: astra, time: {} });
  const source = { limit: { context: 1_050_000, input: 922_000, output: 128_000 } };
  let transform;
  ctx.model.transform = async (callback) => { transform = callback; };
  ctx.model.reload = t.mock.fn();
  ctx.model.list = async () => {
    const draft = { ...astra, limit: { context: 400_000, input: 272_000, output: 128_000 } };
    transform({
      list: () => [draft], get: () => draft,
      provider: { get: () => ({ models: new Map([[astra.id, source]]) }) },
    });
    return { data: [draft] };
  };
  const register = t.mock.method(ctx.rpc, "register");
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  const status = () => register.mock.calls[0].arguments[1].status({ sessionID: "s" });
  const list = () => register.mock.calls[0].arguments[1].models({ sessionID: "s" });
  assert.equal((await status()).window, 400_000);
  assert.equal((await status()).min, 120_000);
  assert.equal((await status()).limit, 300_000);
  assert.deepEqual(await list(), [{
    ...astra, account: "Subscription", window: 400_000, limit: 300_000, min: 120_000, lifetime: 1_800_000,
    waitForSubagents: false,
  }]);
  assert.equal((await ctx.model.list()).data[0].limit.context, 528_000);
  method = "key";
  changes.resolve();
  await settle();
  assert.equal(ctx.model.reload.mock.callCount(), 1);
  assert.equal((await status()).window, 272_000);
  assert.equal((await status()).min, 81_600);
  assert.equal((await status()).limit, 220_000);
  assert.deepEqual(await list(), [{
    ...astra, account: "API key", window: 272_000, limit: 220_000, min: 81_600, lifetime: 1_800_000,
    waitForSubagents: false,
  }]);
});

test("the dialog reads only compaction settings for enabled chat models in one lookup", async (t) => {
  const readModels = t.mock.fn(async () => ({ data: [
    { ...model, name: "Opus", type: "chat", limit: { context: 528_000, input: 400_000 },
      settings: { cache: { ttl: "1h" }, headers: { private: "not for display" } } },
    { providerID: "local", id: "small", limit: { context: 0 } },
    { ...model, id: "disabled", enabled: false, limit: { context: 1 } },
    { ...model, id: "image", type: "image", limit: { context: 1 } },
  ] }));
  const compact = t.mock.fn();
  const ctx = fakeContext({ async *subscribe() {}, compact, readModels });
  ctx.options = {
    sidebar: true, idle: { share: "30%", min: 40_000 },
    models: { "anthropic/*": { threshold: "80%", max: 320_000 }, "local/*": { idle: false, waitForSubagents: true } },
  };
  const register = t.mock.method(ctx.rpc, "register");
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  const { models } = register.mock.calls[0].arguments[1];
  assert.equal(readModels.mock.callCount(), 0);
  assert.deepEqual(await models({ sessionID: "s" }), [
    { ...model, name: "Opus", window: 400_000, limit: 320_000, min: 120_000, lifetime: 3_600_000, waitForSubagents: false },
    { providerID: "local", id: "small", limit: 300_000, waitForSubagents: true },
  ]);
  assert.equal(readModels.mock.callCount(), 1);
  assert.equal(compact.mock.callCount(), 0);
});

test("a disabled sidebar or a session outside this location cannot list model settings", async (t) => {
  for (const sidebar of [true, false]) {
    const readModels = t.mock.fn();
    const ctx = fakeContext({ async *subscribe() {}, compact: t.mock.fn(), readModels });
    ctx.options = { sidebar };
    if (sidebar) ctx.session.get = async () => ({ time: {}, location: { directory: "/other" }, model });
    const register = t.mock.method(ctx.rpc, "register");
    const stop = await plugin.setup(ctx);
    t.after(() => stop?.());
    assert.deepEqual(await register.mock.calls[0].arguments[1].models({ sessionID: "s" }), []);
    assert.equal(readModels.mock.callCount(), 0);
  }
});

test("recovery and the sidebar use the same idle share of the input window", async (t) => {
  const sentAt = Date.now() - 60_000;
  const session = { model, location: { directory: "/work" }, time: { idle: sentAt + 1000 } };
  const ctx = fakeContext({
    async *subscribe() {},
    compact: t.mock.fn(),
    readModels: async () => ({ data: [{ ...model, limit: { context: 528_000, input: 400_000 } }] }),
  });
  ctx.options = { sidebar: true, idle: { min: 40_000, share: "30%" } };
  ctx.session.list = async () => ({ data: ["at", "below"].map(id => ({ ...session, id, outcome: "succeeded" })) });
  ctx.session.get = async () => session;
  ctx.session.context = async ({ sessionID }) => [{
    type: "assistant", model, time: { created: sentAt },
    tokens: { input: sessionID === "at" ? 120_000 : 119_999, output: 0, cache: { read: 0, write: 0 } },
  }];
  const register = t.mock.method(ctx.rpc, "register");
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  const { status } = register.mock.calls[0].arguments[1];
  assert.equal((await status({ sessionID: "below" })).idleAt, undefined);
  const at = await status({ sessionID: "at" });
  assert.equal(at.min, 120_000);
  assert.equal(at.idleAt, sentAt + 270_000);
});

test("a reload restores the original idle deadline without replaying a turn", async (t) => {
  const now = Date.now();
  const sentAt = now - 60_000;
  const compact = t.mock.fn();
  const ctx = fakeContext({ async *subscribe() {}, compact });
  ctx.options = { sidebar: true };
  const register = t.mock.method(ctx.rpc, "register");
  const ids = ["idle", "busy", "expired", "compacted", "changed", "failed", "large"];
  ctx.session.list = async () => ({
    data: ids.map((id) => ({
      id, location: ctx.location, model, outcome: id === "failed" ? "failed" : "succeeded",
      time: { idle: now - 1000, busy: id === "busy" ? now : sentAt },
    })),
  });
  ctx.session.get = async () => ({ location: ctx.location, model, time: { idle: now - 1000, busy: sentAt } });
  ctx.session.context = async ({ sessionID }) => [
    {
      type: "assistant", model: sessionID === "changed" ? { ...model, id: "old" } : model,
      time: { created: sessionID === "expired" ? now - 310_000 : sentAt },
      tokens: { input: sessionID === "large" ? 350_000 : 200_000, output: 0, cache: { read: 0, write: 0 } },
    },
    ...(sessionID === "compacted" ? [{ type: "compaction", status: "completed" }] : []),
    { type: "idle", outcome: "succeeded" },
  ];
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  const methods = register.mock.calls[0].arguments[1];
  for (const sessionID of ids) {
    const status = await methods.status({ sessionID });
    assert.equal(status.idleAt, sessionID === "idle" ? sentAt + 270_000 : undefined, sessionID);
  }
  assert.equal(compact.mock.callCount(), 0);
});

test("a reload only recovers replies that belong to the active account", async (t) => {
  const now = Date.now();
  const compact = t.mock.fn();
  const ctx = fakeContext({
    async *subscribe({ types }) {
      if (!types.includes("session.step.ended")) return;
      yield { type: "session.step.ended", data: { ...largeTurn[2].data, assistantMessageID: "reply" } };
      yield largeTurn[3];
    },
    compact,
  });
  ctx.options = { sidebar: true, subscriptions: { "anthropic/*": { threshold: "70%" } } };
  ctx.integration = { connection: { active: async () => ({ type: "credential", id: "current", method: "key" }) } };
  const session = { model, location: ctx.location, time: { idle: now - 1000 }, outcome: "succeeded" };
  ctx.session.list = async () => ({ data: ["current", "other"].map(id => ({ ...session, id })) });
  ctx.session.get = async () => session;
  ctx.session.context = async ({ sessionID }) => [{
    type: "assistant", id: "reply", model, time: { created: now - 5000 }, credentialID: sessionID,
    tokens: { input: 200_000, output: 0, cache: { read: 0, write: 0 } },
  }];
  const register = t.mock.method(ctx.rpc, "register");
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  const { status } = register.mock.calls[0].arguments[1];
  assert.ok((await status({ sessionID: "current" })).idleAt);
  assert.equal((await status({ sessionID: "other" })).idleAt, undefined);
  assert.equal(compact.mock.callCount(), 0);
});

test("subscription windows respect smaller models and leave API accounts alone", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "auto-compact-accounts-"));
  process.env.HOME = process.env.USERPROFILE = directory;
  t.after(() => {
    process.env.HOME = process.env.USERPROFILE = home;
    rmSync(directory, { recursive: true });
  });
  for (const method of ["oauth", "key", "unknown"]) {
    const ctx = fakeContext({ async *subscribe() {}, compact: t.mock.fn() });
    ctx.options = { subscriptions: { "anthropic/claude-*": { input: 400_000 } } };
    ctx.integration = { connection: { active: async () => {
      if (method === "unknown") throw new Error("unavailable");
      return { type: "credential", method };
    } } };
    const small = { ...model, id: "claude-small", limit: { context: 200_000, output: 64_000 } };
    const large = { ...model, limit: { context: 432_000, output: 128_000 } };
    const drafts = new Map([[small.id, small], [large.id, large]]);
    const sources = structuredClone(drafts);
    sources.get(large.id).limit.context = 1_000_000;
    ctx.model.transform = async (apply) => apply({
      list: () => [...drafts.values()],
      get: (_, id) => drafts.get(id),
      provider: { get: () => ({ models: sources }) },
    });
    const stop = await plugin.setup(ctx);
    t.after(() => stop?.());
    assert.equal(small.limit.context, 200_000);
    assert.equal(small.limit.input ?? small.limit.context, 200_000);
    assert.equal(large.limit.input, method === "oauth" ? 400_000 : undefined);
  }
});

test("the sidebar returns the active model override only when enabled", async (t) => {
  for (const sidebar of [false, true]) {
    const ctx = fakeContext({ async *subscribe() { yield* largeTurn; }, compact: () => {} });
    ctx.options = { sidebar, models: { "anthropic/*": { max: 260_000 } } };
    const register = t.mock.method(ctx.rpc, "register");
    const stop = await plugin.setup(ctx);
    t.after(() => stop?.());
    await settle();
    const methods = register.mock.calls[0].arguments[1];
    const result = await methods.status({ sessionID: "s" });
    assert.deepEqual(result, sidebar ? {
      size: 400_000, window: 432_000, limit: 260_000, min: 150_000, lifetime: 300_000, compacting: true,
    } : {});
  }
});

test("a reload during a request still checks the response when the turn ends", async (t) => {
  const compact = t.mock.fn();
  const ctx = fakeContext({
    async *subscribe() {
      yield { type: "session.step.ended", data: { ...largeTurn[2].data, assistantMessageID: "reply" } };
      yield largeTurn[3];
    },
    compact,
  });
  ctx.session.context = async () => [{ type: "assistant", id: "reply", time: { created: Date.now() }, model }];
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  assert.deepEqual(compact.mock.calls.map(call => call.arguments), [["s"]]);
});

test("a new turn cancels recovery of the previous response", async (t) => {
  const held = Promise.withResolvers();
  const compact = t.mock.fn();
  const ctx = fakeContext({
    async *subscribe() {
      yield { type: "session.step.ended", data: { ...largeTurn[2].data, assistantMessageID: "reply" } };
      yield largeTurn[3];
      yield largeTurn[0];
    },
    compact,
  });
  ctx.session.context = () => held.promise;
  const stop = await plugin.setup(ctx);
  t.after(() => stop?.());
  await settle();
  held.resolve([{ type: "assistant", id: "reply", time: { created: Date.now() }, model }]);
  await settle();
  assert.equal(compact.mock.callCount(), 0);
});

test("a call that fails during one turn does not stop the plugin from compacting the next", async (t) => {
  const readModels = t.mock.fn(async () => models);
  readModels.mock.mockImplementationOnce(async () => Promise.reject(new Error("the server is busy")));
  /** @type {string[]} */
  const compacted = [];

  const stop = await plugin.setup(
    fakeContext({
      async *subscribe() {
        yield* largeTurn;
        yield* largeTurn;
      },
      readModels,
      compact: (sessionID) => compacted.push(sessionID),
    }),
  );
  t.after(() => stop?.());

  await settle();
  assert.deepEqual(compacted, ["s"]);
  const logged = readFileSync(join(home, ".opencode", "auto-compact", "log.jsonl"), "utf8");
  assert.match(logged, /^.*"event":"error".*the server is busy.*\n$/);
});

test("a turn that starts while the last one is still checked is not compacted", async (t) => {
  /** @type {PromiseWithResolvers<typeof models>} */
  const heldModels = Promise.withResolvers();
  /** @type {string[]} */
  const compacted = [];

  const stop = await plugin.setup(
    fakeContext({
      async *subscribe() {
        yield* largeTurn;
        yield { type: "session.execution.started", data: { sessionID: "s" } };
      },
      readModels: () => heldModels.promise,
      compact: (sessionID) => compacted.push(sessionID),
    }),
  );
  t.after(() => stop?.());

  await settle();
  heldModels.resolve(models);
  await settle();
  assert.deepEqual(compacted, []);
});

test("a reloaded copy stops the one that never got its cleanup, so a turn is compacted once", async (t) => {
  const compact = t.mock.fn();
  const turnEnd = Promise.withResolvers();
  const start = () => plugin.setup(fakeContext({
    async *subscribe({ signal }) {
      await turnEnd.promise;
      if (!signal.aborted) yield* largeTurn;
    },
    compact,
  }));
  await start();
  const stop = await start();
  t.after(() => stop?.());
  turnEnd.resolve(undefined);
  await settle();
  assert.equal(compact.mock.callCount(), 1);
});
