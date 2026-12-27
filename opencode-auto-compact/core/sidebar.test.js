import assert from "node:assert/strict";
import { test } from "node:test";
import { readSidebar, readSettings } from "./settings.js";
import { rows, midTurn } from "./sidebar.js";

test("the sidebar is opt-in for the plugin", () => {
  assert.equal(readSidebar({}), false);
  assert.equal(readSidebar({ sidebar: true }), true);
  assert.throws(() => readSidebar({ sidebar: 1 }), /expected true or false/);
  assert.doesNotThrow(() => readSettings({ sidebar: true }));
});

test("native limits use the buffer, with OpenCode's minimum reserve only for defaults", () => {
  assert.equal(midTurn(100_000, {}), 84_000);
  assert.equal(midTurn(100_000, { buffer: "10%" }), 90_000);
  assert.equal(midTurn(100_000, { buffer: 5000 }), 95_000);
  assert.equal(midTurn(100_000, { auto: false }), undefined);
});

test("remaining tokens and time follow the session, including a cancelled timer", () => {
  const state = { window: 1_000_000, size: 218_000, limit: 260_000, min: 150_000, lifetime: 3_600_000 };
  assert.deepEqual(rows({ ...state, idleAt: 61_001 }, {}, false, 1), [
    "Context   218k / 1M", "Turn end  260k · 42k left", "Mid-turn  ~850k · 632k left",
    "Idle      in 1m 01s", "Cache     1h",
  ]);
  assert.match(rows(state, {}, true, 1)[3], /Working/);
  assert.match(rows({ ...state, size: 100 }, {}, false, 1)[3], /Below 150k/);
  assert.match(rows({ ...state, compacting: true }, {}, false, 1)[3], /Compacting/);
});
