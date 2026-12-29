// Follows the sessions of one server, and compacts one when its turn ends too large, or when it
// sits idle until just before its prompt cache expires.
import { cacheLifetime, IDLE_SHARE, idleMinimum, turnEndLimit } from "./limits.js";

/** @typedef {import("./settings.js").ModelRef} ModelRef */
/** @typedef {import("./settings.js").Settings} Settings */
/** @typedef {{ input: number, output: number, reasoning: number, cache: { read: number, write: number } }} Tokens */

/**
 * @typedef {object} Host
 * @property {(sessionID: string) => Promise<{ followed: boolean, model?: ModelRef, busy?: boolean, idleSince?: number }>} readSession
 *   `followed` is false for a session to leave alone, such as a subagent or an archived one.
 * @property {(model: ModelRef) => Promise<{ window: import("./limits.js").Window, ttl?: string } | undefined>} readModel
 * @property {(sessionID: string) => Promise<boolean>} hasRunningSubagent
 * @property {(sessionID: string, messageID: string) => Promise<{ model: ModelRef, sentAt: number } | undefined>} [readRequest]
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
 * @property {boolean} [fromPreviousAccount] A reply can arrive after the account that sent the request changed.
 * @property {number} turn counts the turns, so a check of an earlier turn can tell that it is stale
 * @property {"turn-end" | "idle"} [requested] the compaction this plugin asked for and that has not ended
 * @property {boolean} [compacted] true until the first response after a compaction is logged
 * @property {NodeJS.Timeout} [idleTimer]
 * @property {number} [idleAt]
 * @property {boolean} [compacting]
 */

/** setTimeout fires at once for a longer delay than this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** @param {{ host: Host, settingsFor: (model: ModelRef) => Settings, changed?: (id: string) => void }} parts */
export function createCompactor({ host, settingsFor, changed }) {
  /** @type {Map<string, Tracked>} */
  const sessions = new Map();
  // A manual or native compaction can finish before this instance sees its first step.
  const awaitingResponse = new Set();
  /** A reload can split a step. Only its own turn end can recover the missing request.
   * @type {Map<string, { messageID: string, size: number }>}
   */
  const orphaned = new Map();
  // Recovered requests predate this plugin instance, so any later switch invalidates their cache.
  /** @type {Set<string>} */
  const switched = new Set();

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
    const { idle } = settingsFor(session.model);
    const [{ followed, model, busy }, info] = await Promise.all([
      host.readSession(sessionID),
      idle && idle.share ? host.readModel(session.model).catch(error => {
        host.log({ event: "error", sessionID, during: "idle model lookup", error: String(error) });
      }) : undefined,
    ]);
    // The next request goes to another model, which has no cache of this session to save.
    const sameModel = model?.providerID === session.model.providerID && model.id === session.model.id;
    // A new turn cancelled this timer during the read, and may have started its own.
    if (!ownTimer || session.idleTimer !== ownTimer) return;
    session.idleAt = undefined;
    changed?.(sessionID);
    if (!followed || !sameModel || busy || !idle) return;
    if (idle.share && (!info || session.size < idleMinimum(info.window, idle))) return;
    // The machine may have slept. Without a cache, the compaction costs what it should save.
    if (Date.now() >= session.sentAt + lifetime) return;
    await compact(sessionID, session, "idle");
  }

  /**
   * @param {string} sessionID
   * @param {Tracked} session
   * @param {number} lifetime
   */
  function scheduleIdle(sessionID, session, lifetime) {
    const idleAt = session.sentAt + lifetime * IDLE_SHARE;
    const delay = idleAt - Date.now();
    if (delay > MAX_TIMER_MS || Date.now() >= session.sentAt + lifetime) return;
    session.idleAt = idleAt;
    session.idleTimer = setTimeout(() => void compactIdle(sessionID, session, lifetime), delay);
    session.idleTimer.unref?.();
  }

  return {
    /** The previous account's cache cannot be assumed warm on the new account. @param {string} providerID */
    accountChanged(providerID) {
      switched.add(providerID);
      for (const [id, session] of sessions) {
        if (session.model.providerID !== providerID) continue;
        session.turn++;
        session.hasResponse = false;
        session.fromPreviousAccount = true;
        cancelIdle(id);
        changed?.(id);
      }
    },

    /**
     * Restore only an idle deadline. A reload must never replay a turn-end request.
     * @param {string} sessionID
     * @param {{ model: ModelRef, sentAt: number, size: number, lifetime: number }} snapshot
     */
    restoreIdle(sessionID, { model, sentAt, size, lifetime }) {
      if (switched.has(model.providerID) || sessions.has(sessionID) || awaitingResponse.has(sessionID)) return;
      const session = { model, sentAt, size, hasResponse: false, turn: 0 };
      sessions.set(sessionID, session);
      scheduleIdle(sessionID, session, lifetime);
      changed?.(sessionID);
    },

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
      orphaned.delete(sessionID);
      cancelIdle(sessionID);
      const session = sessions.get(sessionID);
      if (session) session.compacting = true;
    },

    /** @param {string} sessionID */
    turnStarted(sessionID) {
      orphaned.delete(sessionID);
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
      orphaned.delete(sessionID);
      cancelIdle(sessionID);
      const session = sessions.get(sessionID);
      if (session) Object.assign(session, { model, sentAt, fromPreviousAccount: false });
      else sessions.set(sessionID, { model, sentAt, size: 0, hasResponse: false, turn: 0, compacted: awaitingResponse.delete(sessionID) });
    },

    /**
     * @param {string} sessionID
     * @param {Tokens} tokens
     * @param {string} [messageID]
     */
    async stepEnded(sessionID, { input, output, cache }, messageID) {
      const session = sessions.get(sessionID);
      const size = input + cache.read + cache.write + output;
      if (!session) {
        if (messageID) orphaned.set(sessionID, { messageID, size });
        return;
      }
      session.size = size;
      session.hasResponse = !session.fromPreviousAccount;
      if (!session.compacted) return;
      session.compacted = false;
      if ((await host.readSession(sessionID)).followed) host.log({ event: "resumed", sessionID, size: session.size });
    },

    /** @param {string} sessionID */
    async turnEnded(sessionID) {
      const reply = orphaned.get(sessionID);
      if (reply) {
        const request = await host.readRequest?.(sessionID, reply.messageID);
        if (orphaned.get(sessionID) !== reply) return;
        orphaned.delete(sessionID);
        if (!request || switched.has(request.model.providerID)) return;
        sessions.set(sessionID, { ...request, size: reply.size, hasResponse: true, turn: 0 });
        if (awaitingResponse.delete(sessionID)) host.log({ event: "resumed", sessionID, size: reply.size });
      }
      const session = sessions.get(sessionID);
      if (!session?.hasResponse) return;
      const { size, turn } = session;
      const model = await host.readModel(session.model);
      if (!model || session.turn !== turn) return;
      const settings = settingsFor(session.model);
      const isTooLarge = size >= turnEndLimit(model.window, settings);
      const lifetime = cacheLifetime(session.model.providerID, model.ttl);
      const canIdle = settings.idle && lifetime !== undefined && size >= idleMinimum(model.window, settings.idle);
      if (!isTooLarge && !canIdle) return;

      if (!(await host.readSession(sessionID)).followed) return;
      if (settings.waitForSubagents && (await host.hasRunningSubagent(sessionID))) return;
      // During the reads, a new turn started, or the session was deleted, or the plugin stopped.
      if (session.turn !== turn || sessions.get(sessionID) !== session) return;
      if (isTooLarge) return compact(sessionID, session, "turn-end");

      if (lifetime) scheduleIdle(sessionID, session, lifetime);
    },

    /**
     * @param {string} sessionID
     * @param {{ reason: "auto" | "manual", model?: ModelRef, cost?: number, tokens?: Tokens }} compaction
     */
    async compactionEnded(sessionID, { reason, model: writer, ...usage }) {
      orphaned.delete(sessionID);
      cancelIdle(sessionID);
      const session = sessions.get(sessionID);
      const trigger = reason === "auto" ? "mid-turn" : (session?.requested ?? "manual");
      const size = session?.size;
      if (session) Object.assign(session, { requested: undefined, hasResponse: false, compacted: true, compacting: false });
      else awaitingResponse.add(sessionID);
      const current = await host.readSession(sessionID);
      if (!current.followed) {
        awaitingResponse.delete(sessionID);
        return;
      }
      const model = writer ?? session?.model ?? current.model;
      host.log({
        event: "compacted", sessionID, trigger, ...usage,
        ...(model && { model: `${model.providerID}/${model.id}` }),
        ...(size && { size }),
      });
    },

    /**
     * @param {string} sessionID
     * @param {string} error
     * @param {"auto" | "manual"} [reason]
     */
    async compactionFailed(sessionID, error, reason) {
      const session = sessions.get(sessionID);
      const trigger = reason === "auto" ? "mid-turn" : (session?.requested ?? reason ?? "other");
      const size = session?.size;
      if (session) Object.assign(session, { requested: undefined, compacting: false });
      if (!(await host.readSession(sessionID)).followed) return;
      host.log({ event: "failed", sessionID, trigger, ...(size && { size }), error });
    },

    /** @param {string} sessionID */
    forget(sessionID) {
      orphaned.delete(sessionID);
      cancelIdle(sessionID);
      sessions.delete(sessionID);
      awaitingResponse.delete(sessionID);
    },

    dispose() {
      for (const sessionID of sessions.keys()) cancelIdle(sessionID);
      sessions.clear();
      awaitingResponse.clear();
      orphaned.clear();
      switched.clear();
    },
  };
}
