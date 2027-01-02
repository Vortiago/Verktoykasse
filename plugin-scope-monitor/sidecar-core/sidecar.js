// canonical source: sidecar-core/sidecar.js@39dda59 sha256:b8aad1b9a25195cb169b77b729f85882a0ae4c4f1b52c1cc72772a8016b35b80 - @generated vendored copy, do not edit here
// The loop every sidecar shares: when to look at a conversation, what is new in it, and when to
// speak up. A job says what to do with the text. A host connects the loop to one tool.
import { parseJsonReply } from "./json-reply.js";
import { splitUnread, takeBatch } from "./transcript.js";

/** `tool` is what a tool returned. Anyone can have written that text, so it is never a request. */
/** @typedef {"user" | "assistant" | "tool" | "reminder" | "notice"} Role */
/** @typedef {{ id: string, role: Role, text: string, isComplete: boolean, contextOnly?: boolean }} Message */
/** @typedef {{ unread: Message[], earlier: Message[], hasTurnEnded: boolean, isRefresh?: boolean }} Look */

/**
 * What a sidecar does with a conversation. Every function is pure.
 * @template Data
 * @typedef {object} Job
 * @property {number} maxUnreadChars How much new conversation fits in one prompt. The rest waits for the next look.
 * @property {boolean} [reviewEarlier] On Refresh, keep earlier evidence separate even when there are no new messages.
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
 * @property {(sessionID: string, signal?: AbortSignal, mode?: "refresh") => Promise<Message[]>} readMessages
 * @property {(prompt: string, signal: AbortSignal, sessionID: string) => Promise<string>} generate
 * @property {(sessionID: string) => SavedState | undefined} load
 * @property {(sessionID: string, state: SavedState) => void} save
 * @property {(sessionID: string, entry: Record<string, unknown>) => void} log
 * @property {(ms: number, signal: AbortSignal) => Promise<void>} [sleep] For a tool without timers. An abort ends the wait early.
 * @property {(sessionID: string) => Promise<boolean>} [canRemind] Without it, the sidecar never speaks up.
 * @property {(sessionID: string, text: string) => Promise<boolean>} [remind] False if activity prevented submission.
 */

/**
 * @typedef {object} Turn
 * @property {boolean} isFinished
 * @property {boolean} hasRead
 * @property {boolean} hasReminderWithoutWork No tool has run since the latest reminder.
 */

/** @typedef {Set<string> | "all" | "refresh"} Request */

/**
 * @typedef {object} Run
 * @property {AbortController} controller
 * @property {Turn} turn Replaced when a turn starts, so a look can tell its turn is over.
 * @property {Set<string> | "all" | undefined} request Deliveries, or all unread work at a turn boundary.
 * @property {boolean} wantsRefresh Only a turn ending can ask for a reminder, so a manual review cannot replace it.
 * @property {Map<string, Message>} backlog Unread messages held across failures and compaction until a successful save.
 * @property {Promise<void> | null} looking
 * @property {{ openItems: string, sent: number }} reminded
 */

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
  const sleep = host.sleep ?? sleepOnTimer;

  /** @param {string} sessionID */
  function runFor(sessionID) {
    const known = runs.get(sessionID);
    if (known) return known;
    /** @type {Run} */
    const run = {
      controller: new AbortController(),
      turn: newTurn(),
      request: undefined,
      wantsRefresh: false,
      backlog: new Map(),
      looking: null,
      reminded: { openItems: "", sent: 0 },
    };
    runs.set(sessionID, run);
    return run;
  }

  // Each session queues at most one automatic look and one manual review behind the running look.
  /** @param {string} sessionID @param {Run} run @param {"all" | "refresh" | { messageID: string }} [request] */
  function requestLook(sessionID, run, request = "all") {
    if (request === "refresh") run.wantsRefresh = true;
    else if (request === "all") run.request = "all";
    else {
      run.request ??= new Set();
      if (run.request instanceof Set) run.request.add(request.messageID);
    }
    run.looking ??= lookWhileWanted(sessionID, run);
    return run.looking;
  }

  /** @param {string} sessionID @param {Run} run */
  function isCurrentRun(sessionID, run) {
    return !signal?.aborted && runs.get(sessionID) === run;
  }

  /** @param {string} sessionID @param {Run} run @param {Turn} turn */
  function isCurrentTurn(sessionID, run, turn) {
    return isCurrentRun(sessionID, run) && run.turn === turn;
  }

  /** The turn can end while the host answers. @param {string} sessionID @param {Run} run @param {Turn} turn */
  async function mayRemind(sessionID, run, turn) {
    return Boolean(await host.canRemind?.(sessionID)) && isCurrentTurn(sessionID, run, turn);
  }

  /** @param {string} sessionID @param {Run} run */
  async function lookWhileWanted(sessionID, run) {
    while (isCurrentRun(sessionID, run)) {
      const request = run.wantsRefresh ? "refresh" : run.request;
      if (!request) break;
      if (request === "refresh") run.wantsRefresh = false;
      else run.request = undefined;
      await lookWithRetries(sessionID, run, request);
    }
    // In the same step as the check above: a trigger in between would wait for a look that never comes.
    run.looking = null;
  }

  /** A new trigger gets a fresh deadline. Retries share the original deadline.
   * @param {string} sessionID @param {Run} run @param {Request} request */
  async function lookWithRetries(sessionID, run, request) {
    const finished = new AbortController();
    const signals = [run.controller.signal];
    if (signal) signals.push(signal);
    if (timeout) signals.push(host.sleep ? deadline(timeout.ms, finished.signal) : AbortSignal.timeout(timeout.ms));
    try {
      await attemptLooks(sessionID, run, request, AbortSignal.any(signals));
    } finally {
      finished.abort();
    }
  }

  /** @param {number} ms @param {AbortSignal} finished */
  function deadline(ms, finished) {
    const expired = new AbortController();
    void sleep(ms, finished).then(() => finished.aborted || expired.abort());
    return expired.signal;
  }

  /** @param {string} sessionID @param {Run} run @param {Request} request @param {AbortSignal} stop */
  async function attemptLooks(sessionID, run, request, stop) {
    const turn = run.turn;
    const startedAt = Date.now();
    for (let attempt = 0; isCurrentRun(sessionID, run); attempt++) {
      const attemptedAt = Date.now();
      try {
        stop.throwIfAborted();
        return await lookOnce(sessionID, run, stop, request);
      } catch (error) {
        if (!isCurrentRun(sessionID, run)) return;
        if (stop.aborted && timeout) {
          return host.log(sessionID, { problem: timeout.problem, ms: Date.now() - startedAt });
        }
        const ms = Date.now() - attemptedAt;
        if (attempt === retryDelaysMs.length) return host.log(sessionID, { problem: errorText(error), ms });
        host.log(sessionID, { retry: errorText(error), ms });
        await sleep(retryDelaysMs[attempt], stop);
        // An automatic look cannot replace a manual review of earlier messages.
        const superseded = run.turn !== turn || run.request === "all" || run.wantsRefresh;
        if (!stop.aborted && request !== "refresh" && superseded) return;
      }
    }
  }

  /** A slow model can save a batch while the host reads the transcript. Check saved IDs after the read.
   * @param {string} sessionID @param {Run} run @param {Message[]} messages */
  function rememberUnread(sessionID, run, messages) {
    const state = host.load(sessionID) ?? { seen: [], data: job.emptyData() };
    const seen = new Set(state.seen);
    const { unread, earlier, isComplete } = splitUnread(messages, seen);
    // Compaction can shorten a tool result or remove it. Keep the first complete copy.
    for (const message of unread) {
      if (!run.backlog.has(message.id)) run.backlog.set(message.id, message);
    }
    return { state, seen, earlier, isComplete };
  }

  /** @param {string} sessionID @param {Run} run @param {AbortSignal} stop @param {Request} request */
  async function lookOnce(sessionID, run, stop, request) {
    const turn = run.turn;
    const isTurnFinished = turn.isFinished;
    const isRefresh = request === "refresh";
    const messages = await host.readMessages(sessionID, stop, isRefresh ? "refresh" : undefined);
    if (!isCurrentRun(sessionID, run) || (!isRefresh && run.turn !== turn)) return;
    const { state, seen, earlier, isComplete } = rememberUnread(sessionID, run, messages);
    if (request instanceof Set && ![...request].some(id => run.backlog.get(id)?.role === "user")) return;
    let batch = takeBatch(run.backlog.values(), job.maxUnreadChars);
    const isLastBatch = batch.length === run.backlog.size;
    const reviewEarlier = isRefresh && job.reviewEarlier;
    // Jobs that replace their output can regenerate from the last batch.
    if (isRefresh && !reviewEarlier && !batch.length && earlier.length) {
      const count = job.maxUnreadChars === Infinity ? earlier.length : takeBatch(earlier.toReversed(), job.maxUnreadChars).length;
      batch = earlier.splice(-count);
    }
    const hasTurnEnded = !isRefresh && isTurnFinished && isLastBatch && isComplete;
    if (reviewEarlier) {
      if (onlyReminders(earlier) && onlyReminders(run.backlog.values())) return;
    } else if (!batch.length) {
      // A delayed delivery can read the final message. Only this turn can ask for a fresh decision.
      if (!hasTurnEnded || !turn.hasRead || !earlier.length) return;
      if (!withinLimit(run, turn, job.openItems(state.data))) return;
      if (!(await mayRemind(sessionID, run, turn))) return;
    } else if (onlyReminders(isLastBatch ? batch : run.backlog.values())) return;

    const look = { unread: batch, earlier, hasTurnEnded, isRefresh };
    const startedAt = Date.now();
    stop.throwIfAborted();
    const text = await host.generate(job.buildPrompt(state.data, look), stop, sessionID);
    stop.throwIfAborted();
    const { data, report, reminder } = job.applyReply(state.data, parseJsonReply(text), look);
    for (const message of batch) seen.add(message.id);
    host.save(sessionID, { seen: [...seen], data });
    for (const message of batch) run.backlog.delete(message.id);
    host.log(sessionID, { report, read: batch.length, hasTurnEnded, ms: Date.now() - startedAt });

    if (!isLastBatch) {
      if (isRefresh) run.wantsRefresh = true;
      else run.request = "all";
    }
    if (!isRefresh || (reviewEarlier && batch.length)) recordActivity(run, turn, batch);
    if (!hasTurnEnded || run.turn !== turn) return;
    if (!withinLimit(run, turn, job.openItems(data)) || !reminder) return;
    if (!(await mayRemind(sessionID, run, turn))) return;
    if (!(await host.remind?.(sessionID, reminder))) return;
    run.reminded.sent++;
    host.log(sessionID, { reminder });
  }

  /** A failed batch can span turns. Only work after the last request counts as its answer.
   * @param {Run} run @param {Turn} turn @param {Message[]} batch */
  function recordActivity(run, turn, batch) {
    turn.hasRead = true;
    for (const { role } of batch) {
      if (role === "reminder") turn.hasReminderWithoutWork = true;
      if (role === "user" || role === "tool") turn.hasReminderWithoutWork = false;
      if (role === "user") run.reminded = { openItems: "", sent: 0 };
    }
  }

  /** An answer in words settles the full list, even if the model selects a different subset.
   * @param {Run} run @param {Turn} turn @param {string} openItems */
  function withinLimit(run, turn, openItems) {
    if (!openItems) return false;
    if (run.reminded.openItems !== openItems) run.reminded = { openItems, sent: 0 };
    if (turn.hasReminderWithoutWork) run.reminded.sent = MAX_REMINDERS_WITHOUT_PROGRESS;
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
    /** @param {string} sessionID @param {string} [messageID] */
    promptDelivered: (sessionID, messageID) =>
      requestLook(sessionID, activeRun(sessionID), messageID === undefined ? "all" : { messageID }),
    /** Keep results from long turns without waiting for a running model call. @param {string} sessionID */
    async beforeCompaction(sessionID) {
      const run = runs.get(sessionID);
      if (!run || signal?.aborted) return;
      const messages = await host.readMessages(sessionID);
      if (isCurrentRun(sessionID, run)) rememberUnread(sessionID, run, messages);
    },
    /** A manual refresh reuses the saved data and reads the conversation again. @param {string} sessionID */
    refresh: (sessionID) => requestLook(sessionID, runFor(sessionID), "refresh"),
    // A step invalidates an earlier idle decision without asking the model for an update.
    /** @param {string} sessionID */
    stepEnded(sessionID) {
      activeRun(sessionID);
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

/** @param {number} minutes @param {string} what */
export function timeoutAfter(minutes, what) {
  return { ms: minutes * 60_000, problem: `${what} timed out after ${minutes} ${minutes === 1 ? "minute" : "minutes"}.` };
}

/** @returns {Turn} */
const newTurn = () => ({ isFinished: false, hasRead: false, hasReminderWithoutWork: false });

/** @param {Iterable<Message>} messages */
function onlyReminders(messages) {
  for (const message of messages) if (message.role !== "reminder") return false;
  return true;
}

/** @param {number} ms @param {AbortSignal} signal @returns {Promise<void>} */
function sleepOnTimer(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
  });
}

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
