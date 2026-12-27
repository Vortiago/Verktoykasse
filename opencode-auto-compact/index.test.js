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
