#!/usr/bin/env node
// The gate for this directory, one command for a local session and CI: node tools/check.mjs
// It calls no model: `opencode/eval/run.ts` does that, and costs money.
import { runGate } from "../../sidecar-core/tools/gate.mjs";

runGate(import.meta.url, ["opencode/test/*.test.ts"]);
