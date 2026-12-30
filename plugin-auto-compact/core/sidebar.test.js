import assert from "node:assert/strict";
import { test } from "node:test";
import { readSidebar, readSettings } from "./settings.js";
import { modelColumns, modelGroups, rows, midTurn } from "./sidebar.js";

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

test("the dialog groups identical limits by provider and puts the session model first", () => {
  const astra = {
    providerID: "openai", id: "astra", name: "Astra", account: "Subscription", waitForSubagents: false,
    window: 400_000, limit: 320_000, min: 120_000, lifetime: 1_800_000,
  };
  const models = [
    { ...astra, providerID: "other" },
    { ...astra, id: "sol", name: "Sol" },
    { ...astra, id: "terra", name: "Terra", limit: 260_000 },
    astra,
    { ...astra, id: "wait", name: "Wait", waitForSubagents: true },
  ];
  const groups = modelGroups(models, { providerID: "openai", id: "astra" }, { buffer: "8%" });
  assert.equal(groups.length, 4);
  assert.deepEqual(groups[0], {
    provider: "openai · Subscription", current: "Astra", names: ["Sol"], waitForSubagents: false,
    values: ["400k", "320k", "368k", "120k", "27m", "30m"],
  });
  assert.deepEqual(groups.slice(1).map(group => group.names), [["Terra"], ["Wait"], ["Astra"]]);
  assert.equal(groups[1].values[1], "260k");
  assert.equal(groups[2].waitForSubagents, true);
  assert.equal(groups[3].current, undefined);
});

test("model limits keep exact counts and distinguish disabled idle checks from unknown cache lifetimes", () => {
  const api = {
    providerID: "openai", id: "sol", account: "API key", window: 272_000, limit: 220_000,
    min: 81_600, lifetime: 1_800_000, waitForSubagents: false,
  };
  const [group] = modelGroups([api], undefined, { buffer: "8%" });
  assert.equal(group.provider, "openai · API key");
  assert.deepEqual(group.names, ["sol"]);
  assert.deepEqual(group.values, ["272k", "220k", "250.24k", "81.6k", "27m", "30m"]);
  const [off, unknown] = modelGroups([
    { providerID: "anthropic", id: "haiku", window: 100_000, limit: 80_000, lifetime: 3_600_000, waitForSubagents: false },
    { providerID: "local", id: "small", limit: 300_000, min: 40_000, waitForSubagents: false },
  ], undefined, { auto: false });
  assert.deepEqual(off.values, ["100k", "80k", "Off", "Off", "Off", "1h"]);
  assert.deepEqual(unknown.values, ["—", "300k", "Off", "40k", "—", "Unknown"]);
});

test("duplicate names on a provider show the model IDs even across different limits", () => {
  const model = { name: "Twin", providerID: "p", id: "a", waitForSubagents: false, limit: 50_000 };
  const groups = modelGroups([model, { ...model, id: "b", limit: 60_000 }, { ...model, providerID: "q" }], model, {});
  assert.equal(groups[0].current, "Twin (a)");
  assert.deepEqual(groups[1].names, ["Twin (b)"]);
  assert.deepEqual(groups[2].names, ["Twin"]);
});

test("the dialog keeps a gap before a long check time and labels each value in narrow terminals", () => {
  const groups = modelGroups([{
    providerID: "local", id: "x", window: 400_000, limit: 320_000, min: 120_000,
    lifetime: 900_000, waitForSubagents: false,
  }], undefined, { buffer: "8%" });
  const wide = modelColumns(groups, 82);
  const row = wide.format(groups[0].values);
  assert.match(row, /120k +13m 30s +15m/);
  assert.equal(wide.providerWidth + row.length, wide.header.length);
  assert.equal(wide.header.length, 82);
  const narrow = modelColumns(groups, 50);
  assert.equal(narrow.header, "");
  assert.match(narrow.format(groups[0].values), /Idle min 120k · Check 13m 30s · Cache TTL 15m/);
});
