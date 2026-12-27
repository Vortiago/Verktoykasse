#!/usr/bin/env node
// The local and CI gate installs the types, checks the shared core and runs the tests.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { syncCore } from "./sync-core.mjs";

const cwd = new URL("../", import.meta.url);
const run = (command, args) => execFileSync(command, args, { cwd, stdio: "inherit" });
if (existsSync(new URL("../tasklist-sidecar/", cwd))) syncCore();

// Windows cannot launch npm.cmd without a shell.
const npm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const install = ["install", "--ignore-scripts", "--no-audit", "--no-fund"];
if (existsSync(npm)) run(process.execPath, [npm, ...install]);
else run("npm", install);

const require = createRequire(import.meta.url);
run(process.execPath, [require.resolve("typescript/bin/tsc"), "--noEmit"]);
run(process.execPath, ["--test"]);
console.log("✓ gate: tsc --noEmit and tests passed");
