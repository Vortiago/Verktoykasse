#!/usr/bin/env node
// The OpenCode gate uses real Git worktrees and an in-memory host. The server has a separate smoke test.
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const require = createRequire(import.meta.url)
const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
const npm = existsSync(npmCli) ? [process.execPath, npmCli] : ["npm"]

function run(command, ...args) {
  execFileSync(command, args, { cwd: root, stdio: "inherit" })
}

run(...npm, "install", "--ignore-scripts", "--no-package-lock", "--no-audit", "--no-fund")
run(process.execPath, join(dirname(require.resolve("typescript")), "../bin/tsc"), "--noEmit")
run("python3", "-B", "review/opencode_test.py")
run(process.execPath, "--test", "opencode/test/*.test.ts")
console.log("✓ gate: OpenCode typecheck, adapter and plugin tests passed")
