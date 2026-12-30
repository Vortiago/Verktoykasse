// canonical source: sidecar-core/pace.js@e6eb1fc sha256:0d55e0ce2d61dc918a408012e337f2d73d6b599edd7da44191aa2acac432d388 - @generated vendored copy, do not edit here
// Spaces out the automatic checks of a session, so that many short turns share one check.

/**
 * @param {object} parts
 * @param {number} parts.intervalMs The shortest time between two checks.
 * @param {(sessionID: string) => number | undefined | Promise<number | undefined>} parts.checkedAt
 * @param {(ms: number) => Promise<unknown>} parts.sleep Rejects when the host stops.
 */
export function createPace({ intervalMs, checkedAt, sleep }) {
  /** @type {Map<string, symbol>} */
  const latest = new Map();

  /** @param {string} sessionID @param {number} spokeAt */
  async function remaining(sessionID, spokeAt) {
    const last = await checkedAt(sessionID);
    if (last === undefined) return 0;
    // While the person is away, each wait is as long as the time they had been away at the last check.
    const span = Math.max(intervalMs, last - spokeAt);
    // A clock that was set back must not stop the checks.
    return Math.min(span, last + span - Date.now());
  }

  /**
   * Runs `check` when it is due. A later call for the same session replaces one that still waits.
   * @param {string} sessionID @param {() => void} check
   * @param {number} [spokeAt] The time of the last message from the person.
   */
  return async function pace(sessionID, check, spokeAt = Infinity) {
    const call = Symbol(sessionID);
    latest.set(sessionID, call);
    try {
      for (let wait; (wait = await remaining(sessionID, spokeAt)) > 0;) {
        await sleep(wait);
        if (latest.get(sessionID) !== call) return;
      }
    } catch {
      return;
    }
    if (latest.get(sessionID) === call) latest.delete(sessionID);
    check();
  };
}
