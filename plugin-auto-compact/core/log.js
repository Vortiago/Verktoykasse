// The log file of the plugin. OpenCode's background service drops what a plugin prints, so a
// problem that is only printed is never seen.
import { appendJsonLine } from "../sidecar-core/json-files.ts";

/** The entries of a normal day. Every other entry is a problem. */
const ROUTINE_EVENTS = ["compacted", "resumed"];

/**
 * @param {{ file: string, everything: boolean }} options `everything` is false to write only problems.
 * @returns {(entry: Record<string, unknown> & { event: string }) => void}
 */
export function createLog({ file, everything }) {
  return (entry) => {
    if (!everything && ROUTINE_EVENTS.includes(entry.event)) return;
    appendJsonLine(file, { time: new Date().toISOString(), ...entry });
  };
}
