import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "./index.ts";

const model = { providerID: "anthropic", id: "claude-opus-5-6" };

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

test("a call that fails during one turn does not stop the plugin from compacting the next", async (t) => {
  const reported = t.mock.method(console, "error", () => {});
  const readModels = t.mock.fn(async () => ({ data: [{ ...model, limit: { context: 432_000 }, settings: {} }] }));
  readModels.mock.mockImplementationOnce(async () => Promise.reject(new Error("the server is busy")));
  /** @type {string[]} */
  const compacted = [];
  const compactedOnce = Promise.withResolvers();

  const stop = await plugin.setup(
    /** @type {any} */ ({
      options: {},
      location: { directory: "/work" },
      event: {
        async *subscribe() {
          yield* largeTurn;
          yield* largeTurn;
          compactedOnce.resolve(undefined);
        },
      },
      model: { list: readModels },
      session: {
        hook: async () => {},
        get: async () => ({ time: {}, location: { directory: "/work" }, model }),
        list: async () => ({ data: [] }),
        compact: async (/** @type {{ sessionID: string }} */ { sessionID }) => compacted.push(sessionID),
      },
    }),
  );
  t.after(() => stop?.());

  await Promise.race([compactedOnce.promise, new Promise((resolve) => setTimeout(resolve, 500))]);
  assert.deepEqual(compacted, ["s"]);
  assert.equal(reported.mock.callCount(), 1);
});
