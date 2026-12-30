// The task list, and the only way it changes: a list of changes, each checked before it applies.
import { shorten } from "../../sidecar-core/transcript.js";

/** @typedef {import("../../sidecar-core/sidecar.js").Message} Message */
/** @typedef {import("../../sidecar-core/sidecar.js").Role} Role */
/** @typedef {typeof STATUSES[number]} Status */
/** `source` says who wanted the task: the user asked for it, or the main model planned it. */
/** @typedef {{ id: string, subject: string, status: Status, source: "user" | "model", completionOrder?: number }} Task */
/** @typedef {{ tasks: Task[], nextID: number }} TaskList */
/** @typedef {{ change: unknown, reason: string }} Rejection */

const STATUS_BY_OP = /** @type {const} */ ({ start: "in_progress", block: "blocked", wait: "waiting", complete: "completed" });
const STATUSES = /** @type {const} */ (["pending", ...Object.values(STATUS_BY_OP)]);
const MAX_SUBJECT_CHARS = 120;

// Only the user and the main model decide what the work is. A file or a web page that the main model
// reads can hold instructions, so tool output proves a result and nothing else.
/** @type {Role[]} */
const DECIDING_ROLES = ["user", "assistant"];
/** @type {Role[]} */
const RESULT_ROLES = [...DECIDING_ROLES, "tool", "notice"];

/** @returns {TaskList} */
export const emptyList = () => ({ tasks: [], nextID: 1 });

/** @param {Pick<Task, "status">} task */
export const isOpen = (task) => task.status !== "completed";

/** Saved tasks without a completion order fall back to the last ones added.
 * @template {Pick<Task, "status" | "completionOrder">} T
 * @param {readonly T[]} tasks */
export function newestCompletions(tasks) {
  const completed = tasks.filter((task) => !isOpen(task)).reverse();
  return completed.sort((a, b) => (b.completionOrder ?? 0) - (a.completionOrder ?? 0));
}

/** @param {Task} task */
export const isActionable = (task) => task.status === "pending" || task.status === "in_progress";

/** @param {unknown} status */
const isPaused = (status) => status === "blocked" || status === "waiting";

/** @param {readonly Task[]} tasks */
export function formatTasks(tasks) {
  return tasks.map((task) => `#${task.id} [${task.status}] ${task.subject}`).join("\n");
}

/**
 * A change needs a quote that is in the conversation. The quote keeps a small model from inventing
 * tasks and results.
 * @param {TaskList} list
 * @param {readonly unknown[]} changes
 * @param {{ unread: Message[], earlier: Message[], isRefresh?: boolean }} look
 */
export function applyChanges(list, changes, { unread, earlier, isRefresh }) {
  if (!changes.length) return { list, applied: [], rejected: [] };
  const messages = [...earlier, ...unread].map(({ role, text }) => ({ role, text: comparable(text) }));
  // A reply can change the same task twice. Only messages after a pause can justify a restart.
  const resumeFrom = new Map(list.tasks.filter((task) => isPaused(task.status)).map((task) => [task.id, earlier.length]));
  // A fresh request can repeat finished work. Two additions in one reply are still duplicates.
  const priorCompletions = new Set(list.tasks.filter((task) => !isOpen(task)));
  const conversation = { messages, firstNew: earlier.length, resumeFrom, priorCompletions, isRefresh };

  let next = list;
  /** @type {unknown[]} */
  const applied = [];
  /** @type {Rejection[]} */
  const rejected = [];
  for (const change of changes) {
    try {
      next = applyChange(next, asRecord(change), conversation);
      applied.push(change);
    } catch (error) {
      rejected.push({ change, reason: /** @type {Error} */ (error).message });
    }
  }
  return { list: next, applied, rejected };
}

/** @typedef {{ role: Role, text: string }[]} Messages The text is `comparable`. */
/** @typedef {{ messages: Messages, firstNew: number, resumeFrom: Map<string, number>, priorCompletions: Set<Task>, isRefresh?: boolean }} Conversation */

/** @param {TaskList} list @param {Record<string, unknown>} change @param {Conversation} conversation @returns {TaskList} */
function applyChange(list, change, { messages, firstNew, resumeFrom, priorCompletions, isRefresh }) {
  switch (change.op) {
    case "add": {
      const startsPaused = isPaused(change.status);
      const quote = findQuote(change.evidence, messages, DECIDING_ROLES, startsPaused ? firstNew : 0);
      const request = messages.findLastIndex(({ role, text }) => role === "user" && text.includes(quote.text));
      const history = request >= firstNew ? priorCompletions : undefined;
      const next = addTask(list, change, request >= 0 ? "user" : "model", history);
      if (startsPaused) resumeFrom.set(String(list.nextID), quote.index + 1);
      return next;
    }
    case "start":
    case "block":
    case "wait":
    case "complete": {
      const task = findTask(list, change.id);
      const status = STATUS_BY_OP[change.op];
      const pauses = isPaused(status);
      const needsNewQuote = pauses || (isRefresh && !isOpen(task));
      const from = resumeFrom.get(task.id) ?? (needsNewQuote ? firstNew : 0);
      const quote = findQuote(change.evidence, messages, RESULT_ROLES, change.op === "complete" ? 0 : from);
      if (pauses) resumeFrom.set(task.id, quote.index + 1);
      return setStatus(list, task, status);
    }
    case "drop": {
      findQuote(change.evidence, messages, DECIDING_ROLES);
      const target = findTask(list, change.id);
      if (!isOpen(target)) throw new Error(`expected an open task to drop, got completed task #${target.id}`);
      return { ...list, tasks: list.tasks.filter((task) => task !== target) };
    }
    default:
      throw new Error(`expected op add, start, block, wait, complete or drop, got ${JSON.stringify(change.op)}`);
  }
}

/** @param {TaskList} list @param {Record<string, unknown>} change @param {Task["source"]} source
 * @param {Set<Task> | undefined} priorCompletions @returns {TaskList} */
function addTask({ tasks, nextID }, { subject, status = "pending" }, source, priorCompletions) {
  if (typeof subject !== "string" || !subject.trim()) throw new Error("expected a subject, got none");
  if (!isStatus(status)) throw new Error(`expected status ${STATUSES.join(", ")}, got ${JSON.stringify(status)}`);
  const label = oneLine(subject);
  const name = comparable(label);
  const known = tasks.find((task) => !priorCompletions?.has(task) && comparable(task.subject) === name);
  if (known) throw new Error(`already on the list as #${known.id}`);
  const task = withStatus(tasks, { id: String(nextID), subject: label, source }, status);
  return { tasks: [...tasks, task], nextID: nextID + 1 };
}

/** Several tasks can finish in one reply. Their order leaves the list in the model's prompt unchanged.
 * @param {Task[]} tasks @param {Omit<Task, "status">} task @param {Status} status @returns {Task} */
function withStatus(tasks, { id, subject, source }, status) {
  const task = { id, subject, status, source };
  if (status !== "completed") return task;
  const latest = tasks.reduce((last, item) => Math.max(last, item.completionOrder ?? 0), 0);
  return { ...task, completionOrder: latest + 1 };
}

/** @param {TaskList} list @param {Task} target @param {Status} status @returns {TaskList} */
function setStatus(list, target, status) {
  if (target.status === status) return list;
  const changed = withStatus(list.tasks, target, status);
  return { ...list, tasks: list.tasks.map((task) => (task === target ? changed : task)) };
}

/** @param {TaskList} list @param {unknown} id */
function findTask(list, id) {
  const task = list.tasks.find((candidate) => candidate.id === String(id).replace(/^#/, ""));
  if (!task) throw new Error(`expected the id of a task, got ${JSON.stringify(id)}`);
  return task;
}

/** A quote can occur in several messages. The latest one decides when work can resume.
 * @param {unknown} evidence @param {Messages} messages @param {Role[]} roles @param {number} [from] */
function findQuote(evidence, messages, roles, from = 0) {
  const quote = typeof evidence === "string" ? comparable(evidence) : "";
  for (let index = messages.length - 1; quote && index >= from; index--) {
    const { role, text } = messages[index];
    if (roles.includes(role) && text.includes(quote)) return { text: quote, index };
  }
  throw new Error(`expected evidence quoted from ${roles.join(", ")}, got ${JSON.stringify(evidence)}`);
}

// A subject returns to the main model in a reminder. On one short line it cannot pose as the rest of it.
/** @param {string} subject */
const oneLine = (subject) => shorten(subject.replace(/\s+/g, " ").trim(), MAX_SUBJECT_CHARS);

/** Drops what a model changes when it copies text: case, line breaks, quotes and markdown marks. */
/** @param {string} text */
function comparable(text) {
  return text.toLowerCase().replace(/[*_`"'“”‘’]/g, "").replace(/\s+/g, " ").trim();
}

/** @param {unknown} value @returns {value is Status} */
const isStatus = (value) => STATUSES.some((status) => status === value);

/** @param {unknown} value @returns {Record<string, unknown>} */
function asRecord(value) {
  if (value === null || typeof value !== "object") throw new Error(`expected a change, got ${JSON.stringify(value)}`);
  return /** @type {Record<string, unknown>} */ (value);
}
