#!/usr/bin/env node
// @ts-check
// The gate command for this plugin, one thing to run locally and in CI:
//
//   node tools/check.mjs
//
// Installs TypeScript and Node's types, runs `tsc --noEmit`, then the tests. It
// calls no model: `eval/run.ts` does that, and costs money. Paths derive from
// this file's own location, so the same command works from any directory.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(join(ROOT, "noop.js"));

// A bare `npm` is ENOENT on Windows, and `npm.cmd` cannot be spawned without a
// shell (CVE-2024-27980), so prefer npm's script under this node.
const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const npm = existsSync(npmCli) ? [process.execPath, npmCli] : ["npm"];

// CI checks out clean, so install every run. `--ignore-scripts` keeps a package
// from running its own code at install.
const install = spawnSync(npm[0], [...npm.slice(1), "install", "--no-audit", "--no-fund", "--ignore-scripts"], {
  cwd: ROOT,
  stdio: "inherit",
});
if (install.error || install.status !== 0) {
  console.error(install.error ? `failed to run npm: ${install.error.message}` : "✗ gate: npm install failed");
  process.exit(1);
}

const tsc = join(dirname(require.resolve("typescript")), "..", "bin", "tsc");
const check = spawnSync(process.execPath, [tsc, "--noEmit", "-p", ROOT], { cwd: ROOT, stdio: "inherit" });
if (check.error || check.status !== 0) {
  console.error("✗ gate: tsc --noEmit failed");
  process.exit(1);
}

const tests = spawnSync(process.execPath, ["--test", "test/*.test.ts"], { cwd: ROOT, stdio: "inherit" });
if (tests.error || tests.status !== 0) {
  console.error("✗ gate: tests failed");
  process.exit(1);
}
console.log("✓ gate: tsc --noEmit and tests passed");
