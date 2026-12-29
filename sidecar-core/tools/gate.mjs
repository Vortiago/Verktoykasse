// The gate that every OpenCode plugin in this repo runs, locally and in CI. A plugin's
// tools/check.mjs calls it, so a fix to the gate reaches all of them.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findDrift } from "./vendor.mjs";

/**
 * Checks the vendored core, installs the types, then runs `tsc --noEmit` and the tests. Exits on the
 * first failure.
 * @param {string} checkUrl `import.meta.url` of the plugin's tools/check.mjs
 * @param {string[]} [testPatterns] for a plugin whose test folder also holds helpers
 */
export function runGate(checkUrl, testPatterns = []) {
  const root = fileURLToPath(new URL("..", checkUrl));
  // The core holds no copy of itself.
  if (basename(root) !== "sidecar-core") checkCopies(basename(root));
  // CI checks out clean, so install every run. No package needs to run its own code at install.
  run("npm install", root, [...npm(), "install", "--ignore-scripts", "--no-audit", "--no-fund"]);
  const tsc = createRequire(join(root, "noop.js")).resolve("typescript/bin/tsc");
  run("tsc --noEmit", root, [process.execPath, tsc, "--noEmit", "-p", root]);
  run("node --test", root, [process.execPath, "--test", ...testPatterns]);
}

/** @param {string} plugin */
function checkCopies(plugin) {
  const { outdated, unneeded } = findDrift(plugin);
  const names = [...outdated, ...unneeded];
  if (names.length) fail(`${plugin}/sidecar-core differs from sidecar-core (${names.join(", ")}). Run node sidecar-core/tools/vendor.mjs`);
}

/**
 * A bare `npm` is ENOENT on Windows, and `npm.cmd` cannot be spawned without a shell
 * (CVE-2024-27980), so prefer npm's script under this node.
 */
function npm() {
  const script = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(script) ? [process.execPath, script] : ["npm"];
}

/** @param {string} step @param {string} cwd @param {string[]} command */
function run(step, cwd, [file, ...args]) {
  const { error, status } = spawnSync(file, args, { cwd, stdio: "inherit" });
  if (error || status !== 0) fail(error ? `${step}: ${error.message}` : `${step} failed`);
  console.log(`✓ gate: ${step} passed`);
}

/** @param {string} message */
function fail(message) {
  console.error(`✗ gate: ${message}`);
  process.exit(1);
}
