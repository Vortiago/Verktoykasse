// Follows the sessions of one server, and compacts one when its turn ends too large, or when it
// sits idle until just before its prompt cache expires.
import { cacheLifetime, turnEndLimit } from "./limits.js";

/** @typedef {import("./settings.js").ModelRef} ModelRef */
/** @typedef {import("./settings.js").Settings} Settings */
/** @typedef {{ input: number, output: number, reasoning: number, cache: { read: number, write: number } }} Tokens */

/**
 * @typedef {object} Host
 * @property {(sessionID: string) => Promise<{ followed: boolean, model?: ModelRef }>} readSession
 *   `followed` is false for a session to leave alone, such as a subagent or an archived one.
 * @property {(model: ModelRef) => Promise<{ window: import("./limits.js").Window, ttl?: string } | undefined>} readModel
 * @property {(sessionID: string) => Promise<boolean>} hasRunningSubagent
 * @property {(sessionID: string) => Promise<void>} compact Asks for a compaction and does not wait for it.
 * @property {(entry: Record<string, unknown> & { event: string }) => void} log
 */

/**
 * @typedef {object} Tracked
 * @property {ModelRef} model the model of the latest request
 * @property {number} sentAt when the latest request was sent, which is when its cache lifetime starts
 * @property {number} size tokens in the context, as the latest response measured it
 * @property {boolean} hasResponse whether the running or latest turn got a response. OpenCode runs a
 *   compaction of an idle session as a turn too, and that one has none.
 * @property {number} turn counts the turns, so a check of an earlier turn can tell that it is stale
 * @property {"turn-end" | "idle"} [requested] the compaction this plugin asked for and that has not ended
 * @property {boolean} [compacted] true until the first response after a compaction is logged
 * @property {NodeJS.Timeout} [idleTimer]
 * @property {number} [idleAt]
 * @property {boolean} [compacting]
 */

/** The share of the cache lifetime to wait. The rest is room for the compaction to read the cache. */
const IDLE_SHARE = 0.9;
/** setTimeout fires at once for a longer delay than this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** @param {{ host: Host, settingsFor: (model: ModelRef) => Settings, changed?: (id: string) => void }} parts */
export function createCompactor({ host, settingsFor, changed }) {
  /** @type {Map<string, Tracked>} */
  const sessions = new Map();

  /** @param {string} sessionID */
  function cancelIdle(sessionID) {
    const session = sessions.get(sessionID);
    if (!session) return;
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    session.idleAt = undefined;
  }

  /**
   * @param {string} sessionID
   * @param {Tracked} session
   * @param {"turn-end" | "idle"} trigger
   */
  async function compact(sessionID, session, trigger) {
    session.requested = trigger;
    changed?.(sessionID);
    try {
      await host.compact(sessionID);
    } catch (error) {
      session.requested = undefined;
      changed?.(sessionID);
      host.log({ event: "failed", sessionID, trigger, size: session.size, error: String(error) });
    }
  }

  /**
   * @param {string} sessionID
   * @param {Tracked} session
   * @param {number} lifetime
   */
  async function compactIdle(sessionID, session, lifetime) {
    const ownTimer = session.idleTimer;
    const { followed, model } = await host.readSession(sessionID);
    // The next request goes to another model, which has no cache of this session to save.
    const sameModel = model?.providerID === session.model.providerID && model.id === session.model.id;
    // A new turn cancelled this timer during the read, and may have started its own.
    if (!ownTimer || session.idleTimer !== ownTimer) return;
    session.idleAt = undefined;
    changed?.(sessionID);
    if (!followed || !sameModel) return;
    // The machine may have slept. Without a cache, the compaction costs what it should save.
    if (Date.now() >= session.sentAt + lifetime) return;
    await compact(sessionID, session, "idle");
  }

  return {
    /**
     * @param {string} sessionID
     * @param {ModelRef} [model]
     */
    status(sessionID, model) {
      const session = sessions.get(sessionID);
      const sameModel = !model || (model.providerID === session?.model.providerID && model.id === session.model.id);
      return {
        ...(sameModel && session?.size && !session.compacted ? { size: session.size } : {}),
        ...(sameModel && session?.idleAt ? { idleAt: session.idleAt } : {}),
        compacting: Boolean(session?.requested || session?.compacting),
      };
    },

    /** @param {string} sessionID */
    compactionStarted(sessionID) {
      cancelIdle(sessionID);
      const session = sessions.get(sessionID);
      if (session) session.compacting = true;
    },

    /** @param {string} sessionID */
    turnStarted(sessionID) {
      cancelIdle(sessionID);
      const session = sessions.get(sessionID);
      if (!session) return;
      session.hasResponse = false;
      session.turn += 1;
    },

    /**
     * @param {string} sessionID
     * @param {{ model: ModelRef, sentAt: number }} request
     */
    stepStarted(sessionID, { model, sentAt }) {
      cancelIdle(sessionID);
      const session = sessions.get(sessionID);
      if (session) Object.assign(session, { model, sentAt });
      else sessions.set(sessionID, { model, sentAt, size: 0, hasResponse: false, turn: 0 });
    },

    /**
     * @param {string} sessionID
     * @param {Tokens} tokens
     */
    async stepEnded(sessionID, { input, output, cache }) {
      const session = sessions.get(sessionID);
      if (!session) return;
      session.size = input + cache.read + cache.write + output;
      session.hasResponse = true;
      if (!session.compacted) return;
      session.compacted = false;
      if ((await host.readSession(sessionID)).followed) host.log({ event: "resumed", sessionID, size: session.size });
    },

    /** @param {string} sessionID */
    async turnEnded(sessionID) {
      const session = sessions.get(sessionID);
      if (!session?.hasResponse) return;
      const { size, turn } = session;
      const settings = settingsFor(session.model);
      const model = await host.readModel(session.model);
      if (!model) return;
      const isTooLarge = size >= turnEndLimit(model.window, settings);
      const lifetime = cacheLifetime(session.model.providerID, model.ttl);
      const canIdle = settings.idle !== false && size >= settings.idle.min && lifetime !== undefined;
      if (!isTooLarge && !canIdle) return;

      if (!(await host.readSession(sessionID)).followed) return;
      if (settings.waitForSubagents && (await host.hasRunningSubagent(sessionID))) return;
      // During the reads, a new turn started, or the session was deleted, or the plugin stopped.
      if (session.turn !== turn || sessions.get(sessionID) !== session) return;
      if (isTooLarge) return compact(sessionID, session, "turn-end");

      const idleAt = session.sentAt + Number(lifetime) * IDLE_SHARE;
      const delay = idleAt - Date.now();
      if (delay > MAX_TIMER_MS) return;
      session.idleAt = idleAt;
      session.idleTimer = setTimeout(() => void compactIdle(sessionID, session, Number(lifetime)), delay);
      session.idleTimer.unref?.();
    },

    /**
     * @param {string} sessionID
     * @param {{ reason: "auto" | "manual", cost?: number, tokens?: Tokens }} compaction
     */
    async compactionEnded(sessionID, { reason, ...usage }) {
      cancelIdle(sessionID);
      const session = sessions.get(sessionID);
      if (!session) return;
      const { requested, size, model } = session;
      Object.assign(session, { requested: undefined, hasResponse: false, compacted: true, compacting: false });
      if (!(await host.readSession(sessionID)).followed) return;
      const trigger = reason === "auto" ? "mid-turn" : (requested ?? "manual");
      host.log({ event: "compacted", sessionID, trigger, model: `${model.providerID}/${model.id}`, size, ...usage });
    },

    /**
     * @param {string} sessionID
     * @param {string} error
     */
    async compactionFailed(sessionID, error) {
      const session = sessions.get(sessionID);
      if (!session) return;
      const { requested, size } = session;
      session.requested = undefined;
      session.compacting = false;
      if (!(await host.readSession(sessionID)).followed) return;
      host.log({ event: "failed", sessionID, trigger: requested ?? "other", size, error });
    },

    /** @param {string} sessionID */
    forget(sessionID) {
      cancelIdle(sessionID);
      sessions.delete(sessionID);
    },

    dispose() {
      for (const sessionID of sessions.keys()) cancelIdle(sessionID);
      sessions.clear();
    },
  };
}
