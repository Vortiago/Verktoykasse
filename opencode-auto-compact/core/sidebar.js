// Format the latest measured context and the server's idle deadline for the terminal.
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
 * @param {number | undefined} limit
 * @param {number | undefined} size
 */
function remaining(limit, size) {
  if (!limit || size === undefined) return tokens(limit);
  return `${tokens(limit)} · ${limit > size ? `${tokens(limit - size)} left` : "reached"}`;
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
 */
function idle(state, working, now) {
  if (state.compacting) return "Compacting…";
  if (state.min === undefined) return "Off";
  if (!state.lifetime) return "No cache TTL";
  if (working) return "Working";
  if (state.idleAt) return state.idleAt > now ? `in ${duration(state.idleAt - now)}` : "Checking…";
  if (state.size === undefined) return `From ${tokens(state.min)}`;
  return state.size < state.min ? `Below ${tokens(state.min)}` : "Not scheduled";
}

/**
 * @param {Status} state
 * @param {Native} native
 * @param {boolean} working
 * @param {number} now
 */
export function rows(state, native, working, now) {
  const { size, window, limit, lifetime } = state;
  const ceiling = midTurn(window ?? 0, native);
  return [
    `Context   ${tokens(size)} / ${tokens(window)}`,
    `Turn end  ${remaining(limit, size)}`,
    `Mid-turn  ${native.auto === false ? "Off" : ceiling ? `~${remaining(ceiling, size)}` : "—"}`,
    `Idle      ${idle(state, working, now)}`,
    `Cache     ${lifetime ? duration(lifetime) : "Unknown"}`,
  ];
}
