// Exercise the gate against an independent checkout so it never edits a real vendored copy.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("the core gate checks the revision, stamp and exact bytes of each copy", async t => {
  const root = mkdtempSync(join(tmpdir(), "summary-sync-"));
  t.after(() => rmSync(root, { recursive: true }));
  const canon = join(root, "tasklist-sidecar/core");
  const tools = join(root, "summary-sidecar/tools");
  mkdirSync(canon, { recursive: true });
  mkdirSync(tools, { recursive: true });
  const script = join(tools, "sync-core.mjs");
  copyFileSync(new URL("sync-core.mjs", import.meta.url), script);
  const { syncCore } = await import(pathToFileURL(script).href);
  for (const name of ["sidecar", "json-reply", "settings", "file-store", "transcript"]) {
    writeFileSync(join(canon, `${name}.js`), "const value = 1;\n");
  }
  syncCore("123abcd");
  const target = join(root, "summary-sidecar/core/sidecar.js");
  const original = readFileSync(target, "utf8");
  syncCore("234abcd");
  assert.equal(readFileSync(target, "utf8"), original);
  for (const changed of [
    original.replace("@123abcd", "@"),
    original.replace("sha256:", "sha256:0"),
    original.replace("value", "val\rue"),
  ]) {
    writeFileSync(target, changed);
    assert.throws(() => syncCore(), /sidecar\.js differs/);
    syncCore("123abcd");
    assert.equal(readFileSync(target, "utf8"), original);
  }
  writeFileSync(join(canon, "sidecar.js"), "const value = 2;\n");
  assert.throws(() => syncCore(), /sidecar\.js differs/);
});
