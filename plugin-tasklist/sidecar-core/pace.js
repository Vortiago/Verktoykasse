// canonical source: sidecar-core/pace.js@3fb74e0 sha256:e5ec70a2bdd260206b83a595ecf8dc31ff4abe08f95b4e54579d66c53e1aa1a7 - @generated vendored copy, do not edit here
// Spaces out the automatic checks of a session, so that many short turns share one check.

/**
 * @param {object} parts
 * @param {number} parts.intervalMs The shortest time between two checks.
 * @param {(sessionID: string) => number | undefined | Promise<number | undefined>} parts.checkedAt
 *   The last check that was saved, which can be from before a restart.
 * @param {(ms: number) => Promise<unknown>} parts.sleep Rejects when the host stops.
 */
export function createPace({ intervalMs, checkedAt, sleep }) {
  /** @type {Map<string, symbol>} */
  const latest = new Map();
  /** @type {Map<string, number>} */
  const calledAt = new Map();

  /** @param {string} sessionID @param {number} spokeAt */
  async function remaining(sessionID, spokeAt) {
    const last = Math.max(calledAt.get(sessionID) ?? 0, (await checkedAt(sessionID)) ?? 0);
    if (!last) return 0;
    // While the person is away, each wait is as long as the time they had been away at the last check.
    const span = Math.max(intervalMs, last - spokeAt);
    // A clock that was set back must not stop the checks.
    return Math.min(span, last + span - Date.now());
  }

  return {
    /**
     * Runs `check` when it is due. A later call for the same session replaces one that still waits.
     * @param {string} sessionID @param {() => void} check
     * @param {number} [spokeAt] The time of the last message from the person.
     */
    async whenDue(sessionID, check, spokeAt = Infinity) {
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
      if (latest.get(sessionID) === call) check();
    },
    /** Each model call starts a new interval, also one that fails. @param {string} sessionID */
    modelCalled(sessionID) {
      calledAt.set(sessionID, Date.now());
    },
    /** Also drops a check that still waits. @param {string} sessionID */
    forget(sessionID) {
      latest.delete(sessionID);
      calledAt.delete(sessionID);
    },
  };
}
