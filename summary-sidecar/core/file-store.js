// canonical source: tasklist-sidecar/core/file-store.js@538493c sha256:7134a38025ad91658e863c9c362422cb3de2db757348ef8e38b5932cb367c26f - vendored copy, do not edit here
// Two files per session: `<id>.json` holds the current state, and `<id>.log.jsonl` holds every
// decision, so a person can measure what the sidecar got right.
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** @typedef {import("./sidecar.js").SavedState} SavedState */

/** @param {string} directory */
export function createFileStore(directory) {
  mkdirSync(directory, { recursive: true });
  /** @param {string} sessionID @param {string} extension */
  const pathFor = (sessionID, extension) => join(directory, sessionID.replace(/[^\w.-]/g, "_") + extension);

  return {
    /** @param {string} sessionID @returns {SavedState | undefined} */
    load(sessionID) {
      try {
        return JSON.parse(readFileSync(pathFor(sessionID, ".json"), "utf8"));
      } catch {
        return undefined; // No file yet, or a damaged one. The next look starts afresh.
      }
    },
    /** @param {string} sessionID @param {SavedState} state */
    save(sessionID, state) {
      // Another program can read this file at any time, and a rename never shows it half a file.
      const path = pathFor(sessionID, ".json");
      writeFileSync(`${path}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
      renameSync(`${path}.tmp`, path);
    },
    /** @param {string} sessionID */
    removeState(sessionID) {
      rmSync(pathFor(sessionID, ".json"), { force: true });
    },
    /** @param {string} sessionID @param {Record<string, unknown>} entry */
    log(sessionID, entry) {
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
      appendFileSync(pathFor(sessionID, ".log.jsonl"), `${line}\n`);
    },
  };
}
