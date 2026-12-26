// The loop every sidecar shares: when to look at a conversation, what is new in it, and when to
// speak up. A job says what to do with the text. A host connects the loop to one tool.
import { setTimeout } from "node:timers/promises";
import { parseJsonReply } from "./json-reply.js";
import { splitUnread, takeBatch } from "./transcript.js";

/** `tool` is what a tool returned. Anyone can have written that text, so it is never a request. */
/** @typedef {"user" | "assistant" | "tool" | "reminder" | "notice"} Role */
/** @typedef {{ id: string, role: Role, text: string, isComplete: boolean }} Message */
/** @typedef {{ unread: Message[], earlier: Message[], hasTurnEnded: boolean }} Look */
/** `openItems` identifies what is left: a reminder that changes it made progress. */
/** @typedef {{ text: string, openItems: string }} Reminder */

/**
 * What a sidecar does with a conversation. Every function is pure.
 * @template Data
 * @typedef {object} Job
 * @property {number} maxUnreadChars How much new conversation fits in one prompt. The rest waits for the next look.
 * @property {() => Data} emptyData
 * @property {(data: Data, look: Look) => string} buildPrompt
 * @property {(data: Data, reply: Record<string, unknown>, look: Look) => { data: Data, report: unknown }} applyReply
 *   Throws when the reply is unusable. The messages then stay unread.
 * @property {(data: Data) => Reminder | null} buildReminder Null when there is nothing to say.
 */

/** `seen` holds the ids of the messages the job has read. */
/** @typedef {{ seen: string[], data: any }} SavedState */

/**
 * What a tool provides.
 * @typedef {object} Host
 * @property {(sessionID: string) => Promise<Message[]>} readMessages
 * @property {(prompt: string) => Promise<string>} generate
 * @property {(sessionID: string) => SavedState | undefined} load
 * @property {(sessionID: string, state: SavedState) => void} save
 * @property {(sessionID: string, entry: Record<string, unknown>) => void} log
 * @property {(sessionID: string) => Promise<boolean>} canRemind
 * @property {(sessionID: string, text: string) => Promise<void>} remind
 */

/**
 * @typedef {object} Turn
 * @property {boolean} isFinished
 * @property {boolean} isReminderDue
 * @property {boolean} hasReminder The turn answers a reminder.
 * @property {boolean} hasUsedTools
 */

/**
 * @typedef {object} Run
 * @property {Turn} turn Replaced when a turn starts, so a look can tell its turn is over.
 * @property {number} stepCount
 * @property {number} lastLookAt
 * @property {boolean} isLookWanted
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
 * @param {{ job: Job<any>, host: Host, signal?: AbortSignal, retryDelaysMs?: readonly number[] }} parts
 */
export function createSidecar({ job, host, signal, retryDelaysMs = RETRY_DELAYS_MS }) {
  /** @type {Map<string, Run>} */
  const runs = new Map();

  /** @param {string} sessionID */
  function runFor(sessionID) {
    const known = runs.get(sessionID);
    if (known) return known;
    /** @type {Run} */
    const run = {
      turn: newTurn(),
      stepCount: 0,
      lastLookAt: 0,
      isLookWanted: false,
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
  async function lookWhileWanted(sessionID, run) {
    while (run.isLookWanted && !signal?.aborted) {
      run.isLookWanted = false;
      await lookWithRetries(sessionID, run);
    }
    // In the same step as the check above: a trigger in between would wait for a look that never comes.
    run.looking = null;
  }

  /** Logs a `problem` only when every try failed. @param {string} sessionID @param {Run} run */
  async function lookWithRetries(sessionID, run) {
    for (let attempt = 0; !signal?.aborted; attempt++) {
      const startedAt = Date.now();
      try {
        return await lookOnce(sessionID, run);
      } catch (error) {
        if (signal?.aborted) return;
        const ms = Date.now() - startedAt;
        if (attempt === retryDelaysMs.length) return host.log(sessionID, { problem: errorText(error), ms });
        host.log(sessionID, { retry: errorText(error), ms });
        await sleep(retryDelaysMs[attempt], signal);
      }
    }
  }

  /** @param {string} sessionID @param {Run} run */
  async function lookOnce(sessionID, run) {
    const turn = run.turn;
    const isTurnFinished = turn.isFinished;
    const state = host.load(sessionID) ?? { seen: [], data: job.emptyData() };
    const { unread, earlier } = splitUnread(await host.readMessages(sessionID), new Set(state.seen));
    if (unread.every((message) => message.role === "reminder")) {
      // The look of the last step can read the final message before the turn ends.
      if (isTurnFinished) await remindOnce(sessionID, run, turn, job.buildReminder(state.data));
      return;
    }

    const batch = takeBatch(unread, job.maxUnreadChars);
    const isLastBatch = batch.length === unread.length;
    const hasTurnEnded = isTurnFinished && isLastBatch;
    const look = { unread: batch, earlier, hasTurnEnded };
    const startedAt = Date.now();
    const text = await host.generate(job.buildPrompt(state.data, look));
    if (signal?.aborted) return;
    const { data, report } = job.applyReply(state.data, parseJsonReply(text), look);
    host.save(sessionID, { seen: [...earlier, ...batch].map((message) => message.id), data });
    host.log(sessionID, { report, read: batch.length, hasTurnEnded, ms: Date.now() - startedAt });

    if (!isLastBatch) run.isLookWanted = true;
    turn.hasReminder ||= batch.some((message) => message.role === "reminder");
    turn.hasUsedTools ||= batch.some((message) => message.role === "tool");
    if (batch.some((message) => message.role === "user")) run.reminded = { openItems: "", sent: 0 };
    if (!hasTurnEnded) return;
    const reminder = job.buildReminder(data);
    if (turn.hasReminder && !turn.hasUsedTools) settle(run, reminder);
    await remindOnce(sessionID, run, turn, reminder);
  }

  // An answer without work says all there is to say about what is still open, so the same question
  // again would only get the same answer.
  /** @param {Run} run @param {Reminder | null} reminder */
  function settle(run, reminder) {
    if (reminder) run.reminded = { openItems: reminder.openItems, sent: MAX_REMINDERS_WITHOUT_PROGRESS };
  }

  /** @param {string} sessionID @param {Run} run @param {Run["turn"]} turn @param {Reminder | null} reminder */
  async function remindOnce(sessionID, run, turn, reminder) {
    if (!turn.isReminderDue) return;
    if (reminder) await remindWithinLimit(sessionID, run, turn, reminder);
    // Only now, so that a reminder that failed is still due when the look is tried again.
    turn.isReminderDue = false;
  }

  /** @param {string} sessionID @param {Run} run @param {Turn} turn @param {Reminder} reminder */
  async function remindWithinLimit(sessionID, run, turn, reminder) {
    const sent = run.reminded.openItems === reminder.openItems ? run.reminded.sent : 0;
    if (sent >= MAX_REMINDERS_WITHOUT_PROGRESS) return;
    if (!(await host.canRemind(sessionID))) return;
    if (run.turn !== turn) return; // The user or a queued prompt started a new turn during the look.
    await host.remind(sessionID, reminder.text);
    run.reminded = { openItems: reminder.openItems, sent: sent + 1 };
    host.log(sessionID, { reminder: reminder.text });
  }

  return {
    /** @param {string} sessionID */
    turnStarted(sessionID) {
      const run = runFor(sessionID);
      run.turn = newTurn();
      run.stepCount = 0;
    },
    /** @param {string} sessionID */
    promptDelivered: (sessionID) => requestLook(sessionID, runFor(sessionID)),
    // The first step often holds the plan, so it gets a look of its own.
    /** @param {string} sessionID */
    async stepEnded(sessionID) {
      const run = runFor(sessionID);
      run.stepCount += 1;
      const isLookOld = Date.now() - run.lastLookAt >= MAX_LOOK_AGE_MS;
      if (isLookOld || run.stepCount % STEPS_PER_LOOK === 1) await requestLook(sessionID, run);
    },
    /** The main model stopped by itself. @param {string} sessionID */
    turnEnded(sessionID) {
      const run = runFor(sessionID);
      run.turn.isFinished = true;
      run.turn.isReminderDue = true;
      return requestLook(sessionID, run);
    },
    /** A person or a failure stopped the main model, so no reminder follows. @param {string} sessionID */
    turnStopped: (sessionID) => requestLook(sessionID, runFor(sessionID)),
    /** @param {string} sessionID */
    forget: (sessionID) => void runs.delete(sessionID),
  };
}

/** @returns {Turn} */
const newTurn = () => ({ isFinished: false, isReminderDue: false, hasReminder: false, hasUsedTools: false });

/** An abort ends the wait early. @param {number} ms @param {AbortSignal} [signal] */
const sleep = (ms, signal) => setTimeout(ms, undefined, { signal }).catch(() => {});

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
