// Format the latest measured context and the server's idle deadline for the terminal.
import { IDLE_SHARE } from "./limits.js";

/** @typedef {{ label: string, value: string, progress?: number }} Row */
/** @typedef {{ auto?: boolean, buffer?: number | string }} Native */
/** @typedef {{ window?: number, limit?: number, size?: number, min?: number, lifetime?: number, idleAt?: number, compacting?: boolean }} Status */

/** OpenCode's calculateCeiling reserves at least 16k when the window can hold twice that.
 * @param {number} window
 * @param {Native} native
 */
export function midTurn(window, { auto, buffer }) {
  if (auto === false || !window) return;
  const reserve = typeof buffer === "string" ? Math.round(window * parseFloat(buffer) / 100) : buffer;
  if (reserve !== undefined && reserve < window) return window - reserve;
  const minimum = 16_000;
  return window - Math.max(Math.floor(window * 0.15), window >= 2 * minimum ? minimum : 0);
}

/** @param {number | undefined} count */
function tokens(count) {
  if (count === undefined) return "—";
  if (count >= 1_000_000 && count % 1_000_000 === 0) return `${count / 1_000_000}M`;
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(Math.ceil(count));
}

/**
 * @param {string} label
 * @param {number | undefined} limit
 * @param {number | undefined} size
 * @param {string} [prefix]
 * @returns {Row}
 */
function remaining(label, limit, size, prefix = "") {
  if (!limit || size === undefined) return { label, value: "—" };
  const value = size < limit ? `${prefix}${tokens(limit - size)} left` : "Reached";
  return { label, value, progress: Math.min(1, size / limit) };
}

/** @param {number} ms */
function duration(ms) {
  const seconds = Math.ceil(ms / 1000);
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/**
 * @param {Status} state
 * @param {boolean} working
 * @param {number} now
 * @returns {Row}
 */
function idle(state, working, now) {
  const label = "Idle";
  if (state.compacting) return { label, value: "Compacting…" };
  if (state.min === undefined) return { label, value: "Off" };
  if (!state.lifetime) return { label, value: "No cache TTL" };
  if (working) return { label, value: "Working" };
  if (state.idleAt) {
    const left = state.idleAt - now;
    if (left <= 0) return { label, value: "Checking…" };
    const value = left >= 60_000 ? `${Math.ceil(left / 60_000)}m` : duration(left);
    return { label, value, progress: Math.max(0, 1 - left / (state.lifetime * IDLE_SHARE)) };
  }
  if (state.size === undefined) return { label, value: `From ${tokens(state.min)}` };
  return { label, value: state.size < state.min ? `Below ${tokens(state.min)}` : "Not scheduled" };
}

/**
 * @param {Status} state
 * @param {Native} native
 * @param {boolean} working
 * @param {number} now
 * @returns {Row[]}
 */
export function rows(state, native, working, now) {
  const { size, window, limit, lifetime } = state;
  const ceiling = midTurn(window ?? 0, native);
  return [
    remaining("Automatic", limit, size),
    native.auto === false ? { label: "Safety net", value: "Off" } : remaining("Safety net", ceiling, size, "~"),
    idle(state, working, now),
    { label: "Current Cache TTL", value: lifetime ? duration(lifetime) : "Unknown" },
  ];
}
