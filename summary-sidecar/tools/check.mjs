#!/usr/bin/env node
// The gate for this directory, one command for a local session and CI: node tools/check.mjs
import { runGate } from "../../sidecar-core/tools/gate.mjs";

runGate(import.meta.url);
