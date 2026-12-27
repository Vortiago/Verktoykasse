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
  const panel = rows({ ...state, idleAt: 61_001 }, {}, false, 1);
  assert.deepEqual(panel.map(({ label, value }) => [label, value]), [
    ["Automatic", "42k left"], ["Safety net", "~632k left"],
    ["Idle", "2m"], ["Current Cache TTL", "1h"],
  ]);
  assert.equal(panel[0].progress, 218 / 260);
  assert.equal(panel[1].progress, 218 / 850);
  assert.equal(rows(state, {}, true, 1)[2].value, "Working");
  assert.equal(rows({ ...state, size: 100 }, {}, false, 1)[2].value, "Below 150k");
  assert.equal(rows({ ...state, compacting: true }, {}, false, 1)[2].value, "Compacting…");
});

test("idle progress reaches the deadline before the cache expires", () => {
  const state = { lifetime: 3_600_000, idleAt: 3_240_000, min: 1 };
  assert.equal(rows(state, {}, false, 1_620_000)[2].progress, 0.5);
  assert.equal(rows(state, {}, false, 3_211_000)[2].value, "29s");
  assert.equal(rows({}, { auto: false }, false, 0)[1].value, "Off");
  assert.equal(rows({}, {}, false, 0)[3].value, "Unknown");
});
