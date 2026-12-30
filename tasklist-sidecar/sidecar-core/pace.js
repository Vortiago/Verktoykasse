// canonical source: sidecar-core/pace.js@34cd087 sha256:844c2ecb1b4b64ee3f2b95032c3d8fcbf2cace9a41ce270a71f8ec4d4eb0c4e2 - @generated vendored copy, do not edit here
// Spaces out the automatic checks of a session, so that many short turns share one check.

/**
 * @param {object} parts
 * @param {number} parts.intervalMs
 * @param {(sessionID: string) => number | undefined | Promise<number | undefined>} parts.checkedAt
 * @param {(ms: number) => Promise<unknown>} parts.sleep Rejects when the host stops.
 */
export function createPace({ intervalMs, checkedAt, sleep }) {
  /** @type {Set<string>} */
  const waiting = new Set();

  /** @param {string} sessionID */
  async function remaining(sessionID) {
    const last = await checkedAt(sessionID);
    // A clock that was set back must not stop the checks.
    return last === undefined ? 0 : Math.min(intervalMs, last + intervalMs - Date.now());
  }

  /** Runs `check` now, or once when the interval since the last check is over.
   * @param {string} sessionID @param {() => void} check */
  return async function pace(sessionID, check) {
    let wait = await remaining(sessionID);
    if (wait > 0) {
      if (waiting.has(sessionID)) return;
      waiting.add(sessionID);
      try {
        // A manual check in the meantime starts a new interval.
        for (; wait > 0; wait = await remaining(sessionID)) await sleep(wait);
      } catch {
        return;
      } finally {
        waiting.delete(sessionID);
      }
    }
    check();
  };
}
