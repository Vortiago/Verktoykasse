import assert from "node:assert/strict";
import { test } from "node:test";
import { createPace } from "./pace.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** @param {import("node:test").TestContext} t */
function paced(t) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  /** @type {Record<string, number | undefined>} */
  const checked = {};
  /** @type {{ ms: number, end: () => void, stop: () => void }[]} */
  const sleeps = [];
  const pace = createPace({
    intervalMs: 300,
    checkedAt: (id) => checked[id],
    sleep: (ms) => new Promise((resolve, reject) => { sleeps.push({ ms, end: () => resolve(undefined), stop: () => reject(new Error("stopped")) }); }),
  });
  /** @type {string[]} */
  const checks = [];
  return {
    checked, sleeps, checks, pace,
    /** @param {string} id @param {number} [spokeAt] */
    async turn(id, spokeAt) {
      void pace.whenDue(id, () => { checks.push(id); }, spokeAt);
      await settle();
    },
    /** @param {number} now */
    async at(now) {
      t.mock.timers.setTime(now);
      for (const { end } of sleeps.splice(0)) end();
      await settle();
    },
  };
}

test("the first check runs at once, and turns within the interval share the next one", async (t) => {
  const app = paced(t);
  await app.turn("a");
  assert.deepEqual(app.checks, ["a"]);
  app.checked.a = 1_000;
  await app.turn("a");
  await app.turn("a");
  await app.turn("b");
  assert.deepEqual(app.checks, ["a", "b"]);
  assert.deepEqual(app.sleeps.map(({ ms }) => ms), [300, 300]);
  await app.at(1_300);
  assert.deepEqual(app.checks, ["a", "b", "a"]);
});

test("a manual check starts a new interval", async (t) => {
  const app = paced(t);
  app.checked.a = 1_000;
  await app.turn("a");
  app.checked.a = 1_200;
  await app.at(1_300);
  assert.deepEqual(app.checks, []);
  assert.equal(app.sleeps[0].ms, 200);
  await app.at(1_500);
  assert.deepEqual(app.checks, ["a"]);
});

test("the wait doubles while the person is away, and their next message ends that", async (t) => {
  const app = paced(t);
  app.checked.a = 1_000;
  await app.turn("a", 0);
  assert.equal(app.sleeps[0].ms, 1_000);
  await app.at(2_000);
  assert.deepEqual(app.checks, ["a"]);
  app.checked.a = 2_000;
  await app.turn("a", 0);
  assert.equal(app.sleeps[0].ms, 2_000);
  t.mock.timers.setTime(2_100);
  await app.turn("a", 2_050);
  assert.equal(app.sleeps[1].ms, 200);
  await app.at(2_300);
  assert.deepEqual(app.checks, ["a", "a"]);
});

test("a model call starts an interval, also when nothing was saved", async (t) => {
  const app = paced(t);
  app.pace.modelCalled("a");
  await app.turn("a");
  assert.equal(app.sleeps[0].ms, 300);
  await app.at(1_300);
  assert.deepEqual(app.checks, ["a"]);
});

test("a forgotten session drops the check that waits, and does not wait for the interval before it", async (t) => {
  const app = paced(t);
  app.pace.modelCalled("a");
  await app.turn("a");
  app.pace.forget("a");
  await app.at(1_300);
  assert.deepEqual(app.checks, []);
  await app.turn("a");
  assert.deepEqual(app.checks, ["a"]);
});

test("a clock that was set back waits one interval, and a host that stops runs nothing", async (t) => {
  const app = paced(t);
  app.checked.a = 9_000;
  await app.turn("a");
  assert.equal(app.sleeps[0].ms, 300);
  app.sleeps[0].stop();
  await settle();
  assert.deepEqual(app.checks, []);
});
