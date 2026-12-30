#!/usr/bin/env node
// Runs the gate of the core and of every plugin that uses it, and names the ones that fail:
//
//   node sidecar-core/tools/check-all.mjs
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { listPlugins } from "./vendor.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** A plugin without a gate fails too, so it cannot go unchecked. @param {string} name */
function passes(name) {
  console.log(`\n== ${name}`);
  return spawnSync(process.execPath, [join(root, name, "tools", "check.mjs")], { stdio: "inherit" }).status === 0;
}

const failed = ["sidecar-core", ...listPlugins()].filter((name) => !passes(name));
if (failed.length) {
  console.error(`✗ gate: failed in ${failed.join(", ")}`);
  process.exit(1);
}
