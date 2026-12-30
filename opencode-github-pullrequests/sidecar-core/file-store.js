// canonical source: sidecar-core/file-store.js@2a2063d sha256:edb726c5cc14a68d7f716d19a3110653138ff1c7dba0bcb012bbdd3978f60bd5 - @generated vendored copy, do not edit here
// Two files per session: `<id>.json` holds the current state, and `<id>.log.jsonl` holds every
// decision, so a person can measure what the sidecar got right.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { appendJsonLine, replaceFile, sessionPath } from "./json-files.ts";

/** @typedef {import("./sidecar.js").SavedState} SavedState */

/** @param {string} directory */
export function createFileStore(directory) {
  mkdirSync(directory, { recursive: true });
  /** @param {string} sessionID */
  const statePath = (sessionID) => sessionPath(directory, sessionID, ".json");

  return {
    /** @param {string} sessionID @returns {SavedState | undefined} */
    load(sessionID) {
      try {
        return JSON.parse(readFileSync(statePath(sessionID), "utf8"));
      } catch {
        return undefined; // No file yet, or a damaged one. The next look starts afresh.
      }
    },
    /** @param {string} sessionID @param {SavedState} state */
    save(sessionID, state) {
      replaceFile(statePath(sessionID), `${JSON.stringify(state, null, 2)}\n`);
    },
    /** @param {string} sessionID */
    removeState(sessionID) {
      rmSync(statePath(sessionID), { force: true });
    },
    /** @param {string} sessionID @param {Record<string, unknown>} entry */
    log(sessionID, entry) {
      appendJsonLine(sessionPath(directory, sessionID, ".log.jsonl"), { at: new Date().toISOString(), ...entry });
    },
  };
}
