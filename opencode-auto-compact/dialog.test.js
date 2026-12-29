import assert from "node:assert/strict";
import { test } from "node:test";
import { click, openModels } from "./dialog.ts";

const settle = () => new Promise(resolve => setImmediate(resolve));

function sidebar(t) {
  const listeners = new Map();
  const calls = [];
  const shown = [];
  let dismiss;
  const models = t.mock.fn(async () => [{ id: "current" }]);
  const context = {
    client: { rpc: () => ({ models }) },
    data: {
      on(type, listener) {
        listeners.set(type, listener);
        return () => listeners.delete(type);
      },
    },
    ui: { dialog: {
      show(render, onClose) {
        calls.push(render());
        dismiss = onClose;
      },
      set(options) { calls.push(options); },
      clear() {
        calls.push("closed");
        dismiss();
      },
    } },
  };
  const open = () => openModels(context, { sessionID: "s", directory: "/project" }, () => "Compaction", value => shown.push(value));
  return { open, calls, models, listeners, shown, dialog: context.ui.dialog, dismiss: () => dismiss() };
}

test("a left click opens a large centred dialog and reads the session's location", async (t) => {
  const app = sidebar(t);
  const stopPropagation = t.mock.fn();
  const mouse = click(app.open);
  mouse({ type: "down", button: 2 });
  mouse({ type: "up", button: 2, stopPropagation });
  mouse({ type: "down", button: 0 });
  mouse({ type: "up", button: 0, isDragging: true, stopPropagation });
  assert.deepEqual(app.calls, []);
  assert.equal(app.models.mock.callCount(), 0);
  mouse({ type: "down", button: 0 });
  mouse({ type: "up", button: 0, stopPropagation });
  await settle();
  assert.equal(stopPropagation.mock.callCount(), 1);
  assert.deepEqual(app.calls, ["Compaction", { size: "large", centered: true }]);
  assert.deepEqual(app.models.mock.calls[0].arguments, [{ sessionID: "s" }, { location: { directory: "/project" } }]);
  assert.deepEqual(app.shown.at(-1), [{ id: "current" }]);
  app.dismiss();
  assert.equal(app.listeners.size, 0);
});

test("a captured drag ends with an ordinary release that must not open the dialog", (t) => {
  const open = t.mock.fn();
  const mouse = click(open);
  const stopPropagation = t.mock.fn();
  for (const type of ["down", "drag", "drag-end", "up"]) mouse({ type, button: 0, stopPropagation });
  assert.equal(open.mock.callCount(), 0);
  assert.equal(stopPropagation.mock.callCount(), 0);
});

test("a burst of updates from one reload needs only one new catalogue read", async (t) => {
  const app = sidebar(t);
  const close = app.open();
  await settle();
  for (const type of ["config.updated", "model.updated", "model.updated"]) app.listeners.get(type)();
  await settle();
  assert.equal(app.models.mock.callCount(), 2);
  close();
});

test("a dialog that fails to open leaves no listeners or outstanding reads", (t) => {
  for (const method of ["show", "set"]) {
    const app = sidebar(t);
    app.dialog[method] = () => { throw new Error("unavailable"); };
    assert.throws(app.open, /unavailable/);
    assert.equal(app.listeners.size, 0);
    assert.equal(app.models.mock.callCount(), 0);
  }
});

test("an open dialog follows the newest model settings and discards late reads after close", async (t) => {
  const app = sidebar(t);
  const old = Promise.withResolvers();
  app.models.mock.mockImplementationOnce(() => old.promise);
  const close = app.open();
  app.listeners.get("model.updated")();
  await settle();
  old.resolve([{ id: "previous" }]);
  await settle();
  assert.deepEqual(app.shown.at(-1), [{ id: "current" }]);
  app.listeners.get("config.updated")();
  close();
  const count = app.shown.length;
  await settle();
  assert.equal(app.shown.length, count);
  assert.equal(app.listeners.size, 0);
  assert.equal(app.calls.at(-1), "closed");
});

test("a reconnect recovers a failed read and leaving the sidebar preserves a replacement dialog", async (t) => {
  const app = sidebar(t);
  app.models.mock.mockImplementationOnce(async () => { throw new Error("unavailable"); });
  const close = app.open();
  await settle();
  assert.equal(app.shown.at(-1), null);
  app.listeners.get("server.connected")();
  await settle();
  assert.deepEqual(app.shown.at(-1), [{ id: "current" }]);
  app.dismiss();
  close();
  assert.equal(app.calls.length, 2);
});
