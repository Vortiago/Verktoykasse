// The log file of the plugin. OpenCode's background service drops what a plugin prints, so a
// problem that is only printed is never seen.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** The entries of a normal day. Every other entry is a problem. */
const ROUTINE_EVENTS = ["compacted", "resumed"];

/**
 * @param {{ file: string, everything: boolean }} options `everything` is false to write only problems.
 * @returns {(entry: Record<string, unknown> & { event: string }) => void}
 */
export function createLog({ file, everything }) {
  return (entry) => {
    if (!everything && ROUTINE_EVENTS.includes(entry.event)) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
    } catch (error) {
      // A full disk must not stop a compaction.
      console.error(`auto-compact: could not write ${file}`, error);
    }
  };
}
