// canonical source: tasklist-sidecar/core/sidecar.js@18363d2 sha256:245a5057ee0f0a83a99c8262361becd9d200232b637e8c4f5fd1b9db3285ab53 - vendored copy, do not edit here
// The loop every sidecar shares: when to look at a conversation, what is new in it, and when to
// speak up. A job says what to do with the text. A host connects the loop to one tool.
import timers from "node:timers/promises";
import { parseJsonReply } from "./json-reply.js";
import { splitUnread, takeBatch } from "./transcript.js";

/** `tool` is what a tool returned. Anyone can have written that text, so it is never a request. */
/** @typedef {"user" | "assistant" | "tool" | "reminder" | "notice"} Role */
/** @typedef {{ id: string, role: Role, text: string, isComplete: boolean }} Message */
/** @typedef {{ unread: Message[], earlier: Message[], hasTurnEnded: boolean }} Look */

/**
 * What a sidecar does with a conversation. Every function is pure.
 * @template Data
 * @typedef {object} Job
 * @property {number} maxUnreadChars How much new conversation fits in one prompt. The rest waits for the next look.
 * @property {() => Data} emptyData
 * @property {(data: Data, look: Look) => string} buildPrompt
 * @property {(data: Data, reply: Record<string, unknown>, look: Look) => { data: Data, report: unknown, reminder: string | null }} applyReply
 *   Only this look can use the reminder. Throws when the reply is unusable, so the messages stay unread.
 * @property {(data: Data) => string} openItems All open work, or an empty string while waiting.
 */

/** `seen` holds the ids of the messages the job has read. */
/** @typedef {{ seen: string[], data: any }} SavedState */

/**
 * What a tool provides.
 * @typedef {object} Host
 * @property {(sessionID: string) => Promise<Message[]>} readMessages
 * @property {(prompt: string, signal: AbortSignal) => Promise<string>} generate
 * @property {(sessionID: string) => SavedState | undefined} load
 * @property {(sessionID: string, state: SavedState) => void} save
 * @property {(sessionID: string, entry: Record<string, unknown>) => void} log
 * @property {(sessionID: string) => Promise<boolean>} canRemind
 * @property {(sessionID: string, text: string) => Promise<boolean>} remind False if activity prevented submission.
 */

/**
 * @typedef {object} Turn
 * @property {number} stepCount
 * @property {boolean} isFinished
 * @property {boolean} hasRead
 * @property {boolean} hasReminder The turn answers a reminder.
 * @property {boolean} hasUsedTools
 */

/**
 * @typedef {object} Run
 * @property {AbortController} controller
 * @property {Turn} turn Replaced when a turn starts, so a look can tell its turn is over.
 * @property {number} lastLookAt
 * @property {boolean} isLookWanted
 * @property {boolean} reread
 * @property {Promise<void> | null} looking
 * @property {{ openItems: string, sent: number }} reminded
 */

const STEPS_PER_LOOK = 3;
// A step can hold a long command, and three of those would leave the list wrong for minutes.
const MAX_LOOK_AGE_MS = 60_000;
const MAX_REMINDERS_WITHOUT_PROGRESS = 2;
// A lost connection is often back at once, and a busy server within seconds.
const RETRY_DELAYS_MS = [2_000, 10_000];

/**
 * Every trigger resolves when the session has nothing left to look at. An aborted `signal` stops the
 * sidecar for good: it drops a look in progress, because another copy may own the session by then.
 * @param {{ job: Job<any>, host: Host, signal?: AbortSignal, retryDelaysMs?: readonly number[],
 *   timeout?: { ms: number, problem: string } }} parts
 */
export function createSidecar({ job, host, signal, retryDelaysMs = RETRY_DELAYS_MS, timeout }) {
  /** @type {Map<string, Run>} */
  const runs = new Map();

  /** @param {string} sessionID */
  function runFor(sessionID) {
    const known = runs.get(sessionID);
    if (known) return known;
    /** @type {Run} */
    const run = {
      controller: new AbortController(),
      turn: newTurn(),
      lastLookAt: 0,
      isLookWanted: false,
      reread: false,
      looking: null,
      reminded: { openItems: "", sent: 0 },
    };
    runs.set(sessionID, run);
    return run;
  }

  // One look at a time per session. Triggers that arrive meanwhile become one more look, so a slow
  // model looks less often instead of falling behind.
  /** @param {string} sessionID @param {Run} run */
  function requestLook(sessionID, run) {
    run.isLookWanted = true;
    run.lastLookAt = Date.now();
    run.looking ??= lookWhileWanted(sessionID, run);
    return run.looking;
  }

  /** @param {string} sessionID @param {Run} run */
  function isCurrentRun(sessionID, run) {
    return !signal?.aborted && runs.get(sessionID) === run;
  }

  /** @param {string} sessionID @param {Run} run */
  async function lookWhileWanted(sessionID, run) {
    while (run.isLookWanted && isCurrentRun(sessionID, run)) await lookWithRetries(sessionID, run);
    // In the same step as the check above: a trigger in between would wait for a look that never comes.
    run.looking = null;
  }

  /** A new trigger gets a fresh deadline. Retries share the original deadline.
   * @param {string} sessionID @param {Run} run */
  async function lookWithRetries(sessionID, run) {
    run.isLookWanted = false;
    const startedAt = Date.now();
    const signals = [run.controller.signal];
    if (signal) signals.push(signal);
    if (timeout) signals.push(AbortSignal.timeout(timeout.ms));
    const stop = AbortSignal.any(signals);
    for (let attempt = 0; isCurrentRun(sessionID, run); attempt++) {
      const attemptedAt = Date.now();
      try {
        stop.throwIfAborted();
        return await lookOnce(sessionID, run, stop);
      } catch (error) {
        if (!isCurrentRun(sessionID, run)) return;
        if (stop.aborted && timeout) {
          return host.log(sessionID, { problem: timeout.problem, ms: Date.now() - startedAt });
        }
        const ms = Date.now() - attemptedAt;
        if (attempt === retryDelaysMs.length) return host.log(sessionID, { problem: errorText(error), ms });
        host.log(sessionID, { retry: errorText(error), ms });
        await sleep(retryDelaysMs[attempt], stop);
        if (run.isLookWanted) return;
      }
    }
  }

  /** @param {string} sessionID @param {Run} run @param {AbortSignal} stop */
  async function lookOnce(sessionID, run, stop) {
    const turn = run.turn;
    const isTurnFinished = turn.isFinished;
    const state = host.load(sessionID) ?? { seen: [], data: job.emptyData() };
    const messages = await host.readMessages(sessionID);
    if (!isCurrentRun(sessionID, run) || run.turn !== turn) return;
    const reread = run.reread;
    run.reread = false;
    let { unread, earlier, isComplete } = splitUnread(messages, new Set(state.seen));
    const limited = job.maxUnreadChars !== Infinity;
    // A refresh with no new input revisits the latest batch without replaying older decisions.
    if (reread && !unread.length && earlier.length) {
      const count = limited ? takeBatch(earlier.toReversed(), job.maxUnreadChars).length : earlier.length;
      unread = earlier.splice(-count);
    }
    const batch = limited ? takeBatch(unread, job.maxUnreadChars) : unread;
    const isLastBatch = batch.length === unread.length;
    const hasTurnEnded = !reread && isTurnFinished && isLastBatch && isComplete;
    if (!unread.length) {
      // The last step can read the final message. Only this turn can ask for a fresh decision.
      if (!hasTurnEnded || !turn.hasRead || !earlier.length) return;
      if (!withinLimit(run, turn, job.openItems(state.data))) return;
      if (!(await host.canRemind(sessionID)) || !isCurrentRun(sessionID, run) || run.turn !== turn) return;
    } else if (unread.every((message) => message.role === "reminder")) return;

    const look = { unread: batch, earlier, hasTurnEnded };
    const startedAt = Date.now();
    stop.throwIfAborted();
    const text = await host.generate(job.buildPrompt(state.data, look), stop);
    stop.throwIfAborted();
    const { data, report, reminder } = job.applyReply(state.data, parseJsonReply(text), look);
    host.save(sessionID, { seen: [...earlier, ...batch].map((message) => message.id), data });
    host.log(sessionID, { report, read: batch.length, hasTurnEnded, ms: Date.now() - startedAt });

    if (!isLastBatch) {
      run.isLookWanted = true;
      run.reread ||= reread;
    }
    if (reread) return;
    turn.hasRead = true;
    turn.hasReminder ||= batch.some((message) => message.role === "reminder");
    turn.hasUsedTools ||= batch.some((message) => message.role === "tool");
    if (batch.some((message) => message.role === "user")) run.reminded = { openItems: "", sent: 0 };
    if (!hasTurnEnded || run.turn !== turn) return;
    if (!withinLimit(run, turn, job.openItems(data)) || !reminder) return;
    if (!(await host.canRemind(sessionID)) || !isCurrentRun(sessionID, run) || run.turn !== turn) return;
    if (!(await host.remind(sessionID, reminder))) return;
    run.reminded.sent++;
    host.log(sessionID, { reminder });
  }

  /** An answer in words settles the full list, even if the model selects a different subset.
   * @param {Run} run @param {Turn} turn @param {string} openItems */
  function withinLimit(run, turn, openItems) {
    if (!openItems) return false;
    if (run.reminded.openItems !== openItems) run.reminded = { openItems, sent: 0 };
    if (turn.hasReminder && !turn.hasUsedTools) run.reminded.sent = MAX_REMINDERS_WITHOUT_PROGRESS;
    return run.reminded.sent < MAX_REMINDERS_WITHOUT_PROGRESS;
  }

  /** New input can arrive before the host reports the next turn. @param {string} sessionID */
  function activeRun(sessionID) {
    const run = runFor(sessionID);
    if (run.turn.isFinished) run.turn = newTurn();
    return run;
  }

  return {
    /** @param {string} sessionID */
    turnStarted(sessionID) {
      runFor(sessionID).turn = newTurn();
    },
    /** @param {string} sessionID */
    promptDelivered: (sessionID) => requestLook(sessionID, activeRun(sessionID)),
    /** A manual refresh reuses the saved data and reads the conversation again. @param {string} sessionID */
    refresh(sessionID) {
      const run = runFor(sessionID);
      run.reread = true;
      return requestLook(sessionID, run);
    },
    // The first step often holds the plan, so it gets a look of its own.
    /** @param {string} sessionID */
    async stepEnded(sessionID) {
      const run = activeRun(sessionID);
      run.turn.stepCount += 1;
      const isLookOld = Date.now() - run.lastLookAt >= MAX_LOOK_AGE_MS;
      if (isLookOld || run.turn.stepCount % STEPS_PER_LOOK === 1) await requestLook(sessionID, run);
    },
    /** The main model stopped by itself. @param {string} sessionID */
    turnEnded(sessionID) {
      const run = runFor(sessionID);
      if (run.turn.isFinished) return run.looking ?? Promise.resolve();
      run.turn.isFinished = true;
      return requestLook(sessionID, run);
    },
    /** A person or a failure stopped the main model, so no reminder follows. @param {string} sessionID */
    turnStopped: (sessionID) => requestLook(sessionID, activeRun(sessionID)),
    /** @param {string} sessionID */
    forget(sessionID) {
      const run = runs.get(sessionID);
      runs.delete(sessionID);
      run?.controller.abort();
    },
  };
}

/** @returns {Turn} */
const newTurn = () => ({ stepCount: 0, isFinished: false, hasRead: false, hasReminder: false, hasUsedTools: false });

/** An abort ends the wait early. @param {number} ms @param {AbortSignal} [signal] */
const sleep = (ms, signal) => timers.setTimeout(ms, undefined, { signal }).catch(() => {});

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
