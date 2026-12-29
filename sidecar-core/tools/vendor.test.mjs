// Runs on a copy of the layout, so it never edits a real vendored copy.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coreImports, findDrift, listPlugins, vendor } from "./vendor.mjs";

/** @param {import("node:test").TestContext} t */
function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), "vendor-"));
  t.after(() => rmSync(root, { recursive: true }));
  const core = join(root, "sidecar-core");
  mkdirSync(core);
  const plugin = join(root, "plugin");
  mkdirSync(join(plugin, "tools"), { recursive: true });
  writeFileSync(join(plugin, "tools", "check.mjs"), 'import "../../sidecar-core/tools/gate.mjs";\n');
  writeFileSync(join(plugin, "index.ts"), 'import "./sidecar-core/loop.js"\n');
  writeFileSync(join(core, "loop.js"), "const value = 1;\n");
  return { core, plugin, copy: join(plugin, "sidecar-core", "loop.js") };
}

const NO_DRIFT = { outdated: [], unneeded: [] };

test("a missing copy is drift until it is vendored", (t) => {
  const { core } = checkout(t);
  assert.deepEqual(findDrift("plugin", core).outdated, ["loop.js"]);
  vendor("plugin", "123abcd", core);
  assert.deepEqual(findDrift("plugin", core), NO_DRIFT);
});

test("a copy that has not changed keeps its stamp", (t) => {
  const { core, copy } = checkout(t);
  vendor("plugin", "123abcd", core);
  vendor("plugin", "234abcd", core);
  assert.match(readFileSync(copy, "utf8"), /^\/\/ canonical source: sidecar-core\/loop\.js@123abcd /);
});

for (const [change, from, to] of [
  ["a stamp without a revision", "@123abcd", "@"],
  ["another hash", "sha256:", "sha256:0"],
  ["an edited body", "value", "other"],
]) {
  test(`${change} is drift, and vendoring repairs it`, (t) => {
    const { core, copy } = checkout(t);
    vendor("plugin", "123abcd", core);
    const original = readFileSync(copy, "utf8");
    writeFileSync(copy, original.replace(from, to));
    assert.deepEqual(findDrift("plugin", core).outdated, ["loop.js"]);
    vendor("plugin", "123abcd", core);
    assert.equal(readFileSync(copy, "utf8"), original);
  });
}

test("a change to the core makes the copy outdated", (t) => {
  const { core } = checkout(t);
  vendor("plugin", "123abcd", core);
  writeFileSync(join(core, "loop.js"), "const value = 2;\n");
  assert.deepEqual(findDrift("plugin", core).outdated, ["loop.js"]);
});

test("a copy that is no longer imported is drift, and vendoring removes it", (t) => {
  const { core, plugin, copy } = checkout(t);
  vendor("plugin", "123abcd", core);
  writeFileSync(join(plugin, "index.ts"), "");
  assert.deepEqual(findDrift("plugin", core).unneeded, ["loop.js"]);
  vendor("plugin", "123abcd", core);
  assert.ok(!existsSync(copy));
});

test("a file that an imported file needs is vendored too", (t) => {
  const { core } = checkout(t);
  writeFileSync(join(core, "loop.js"), 'import "./files.ts";\n');
  writeFileSync(join(core, "files.ts"), "export {}\n");
  assert.deepEqual(findDrift("plugin", core).outdated, ["files.ts", "loop.js"]);
});

test("a file in a folder of the core keeps its folder, and so do its imports from outside it", (t) => {
  const { core, plugin } = checkout(t);
  mkdirSync(join(core, "tool"));
  writeFileSync(join(plugin, "index.ts"), 'import "./sidecar-core/tool/session.ts"\n');
  writeFileSync(join(core, "tool", "session.ts"), 'import "./rows.ts";\nimport "../loop.js";\n');
  writeFileSync(join(core, "tool", "rows.ts"), "export {}\n");
  assert.deepEqual(findDrift("plugin", core).outdated, ["loop.js", "tool/rows.ts", "tool/session.ts"]);
  vendor("plugin", "123abcd", core);
  assert.deepEqual(findDrift("plugin", core), NO_DRIFT);
  writeFileSync(join(plugin, "index.ts"), 'import "./sidecar-core/loop.js"\n');
  assert.deepEqual(findDrift("plugin", core).unneeded, ["tool/rows.ts", "tool/session.ts"]);
  vendor("plugin", "123abcd", core);
  assert.ok(!existsSync(join(plugin, "sidecar-core", "tool")));
});

test("a type import counts, and the gate does not", () => {
  assert.deepEqual(coreImports('/** @type {import("../../sidecar-core/a.js").A} */ import "../../sidecar-core/tools/gate.mjs"'), ["a.js"]);
});

test("a folder is a plugin when it imports the core or runs its gate", (t) => {
  const { core, plugin } = checkout(t);
  for (const [name, source] of [["gate-only", "tools/gate.mjs"], ["core-only", "loop.js"], ["unrelated", ""]]) {
    mkdirSync(join(plugin, "..", name));
    writeFileSync(join(plugin, "..", name, "a.mjs"), source && `import "../sidecar-core/${source}";\n`);
  }
  assert.deepEqual(listPlugins(core), ["core-only", "gate-only", "plugin"]);
});

test("a checkout with CRLF line endings is no drift", (t) => {
  const { core, copy } = checkout(t);
  vendor("plugin", "123abcd", core);
  for (const path of [copy, join(core, "loop.js")]) writeFileSync(path, readFileSync(path, "utf8").replaceAll("\n", "\r\n"));
  assert.deepEqual(findDrift("plugin", core), NO_DRIFT);
});

test("every plugin in this checkout carries the current core", () => {
  for (const plugin of listPlugins()) assert.deepEqual(findDrift(plugin), NO_DRIFT, plugin);
});
