// The loop every sidecar shares: when to look at a conversation, what is new in it, and when to
// speak up. A job says what to do with the text. A host connects the loop to one tool.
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

/** `seen` holds the ids of the messages the job has read. A host may add `session` for other readers. */
/** @typedef {{ seen: string[], data: any, session?: { title: string, directory: string } }} SavedState */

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
 * @property {boolean} isLookWanted
 * @property {Promise<void> | null} looking
 * @property {{ openItems: string, sent: number }} reminded
 */

const STEPS_PER_LOOK = 3;
const MAX_REMINDERS_WITHOUT_PROGRESS = 2;

/**
 * Every trigger resolves when the session has nothing left to look at. An aborted `signal` stops the
 * sidecar for good: it drops a look in progress, because another copy may own the session by then.
 * @param {{ job: Job<any>, host: Host, signal?: AbortSignal }} parts
 */
export function createSidecar({ job, host, signal }) {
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
    run.looking ??= lookWhileWanted(sessionID, run);
    return run.looking;
  }

  /** @param {string} sessionID @param {Run} run */
  async function lookWhileWanted(sessionID, run) {
    while (run.isLookWanted && !signal?.aborted) {
      run.isLookWanted = false;
      const startedAt = Date.now();
      try {
        await lookOnce(sessionID, run);
      } catch (error) {
        if (signal?.aborted) break;
        host.log(sessionID, { problem: errorText(error), ms: Date.now() - startedAt });
      }
    }
    // In the same step as the check above: a trigger in between would wait for a look that never comes.
    run.looking = null;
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
    turn.isReminderDue = false;
    if (!reminder) return;
    const sent = run.reminded.openItems === reminder.openItems ? run.reminded.sent : 0;
    if (sent >= MAX_REMINDERS_WITHOUT_PROGRESS) return;
    if (!(await host.canRemind(sessionID))) return;
    if (run.turn !== turn) return; // The user or a queued prompt started a new turn during the look.
    run.reminded = { openItems: reminder.openItems, sent: sent + 1 };
    await host.remind(sessionID, reminder.text);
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
      if (run.stepCount % STEPS_PER_LOOK === 1) await requestLook(sessionID, run);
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

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
