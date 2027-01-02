#!/usr/bin/env node
// The shared gate checks the vendored router. The Python adapter also needs a Git worktree.
import { execFileSync } from "node:child_process"
import { runGate } from "../../sidecar-core/tools/gate.mjs"

runGate(import.meta.url, ["opencode/test/*.test.ts"])
execFileSync("python3", ["-B", "review/opencode_test.py"], { cwd: new URL("../", import.meta.url), stdio: "inherit" })
