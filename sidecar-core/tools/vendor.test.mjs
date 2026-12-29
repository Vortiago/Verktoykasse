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
  ["an edited body", "value", "val\rue"],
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

test("a type import counts, and the gate does not", () => {
  assert.deepEqual(coreImports('/** @type {import("../../sidecar-core/a.js").A} */ import "../../sidecar-core/tools/gate.mjs"'), ["a.js"]);
});

test("a plugin is a folder whose check runs the gate", (t) => {
  const { core } = checkout(t);
  assert.deepEqual(listPlugins(core), ["plugin"]);
});

test("every plugin in this checkout carries the current core", () => {
  for (const plugin of listPlugins()) assert.deepEqual(findDrift(plugin), NO_DRIFT, plugin);
});
