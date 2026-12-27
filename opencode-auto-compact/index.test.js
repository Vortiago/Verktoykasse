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
