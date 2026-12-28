// The task list, and the only way it changes: a list of changes, each checked before it applies.
import { shorten } from "../../core/transcript.js";

/** @typedef {import("../../core/sidecar.js").Message} Message */
/** @typedef {import("../../core/sidecar.js").Role} Role */
/** @typedef {typeof STATUSES[number]} Status */
/** `source` says who wanted the task: the user asked for it, or the main model planned it. */
/** @typedef {{ id: string, subject: string, status: Status, source: "user" | "model", completionOrder?: number }} Task */
/** `clearsOnAdd` is true once the user speaks while nothing is open: the next task starts a new list. */
/** @typedef {{ tasks: Task[], nextID: number, clearsOnAdd: boolean }} TaskList */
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
export const emptyList = () => ({ tasks: [], nextID: 1, clearsOnAdd: false });

/** @param {Task} task */
export const isOpen = (task) => task.status !== "completed";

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
 * @param {{ unread: Message[], earlier: Message[] }} look
 */
export function applyChanges(list, changes, { unread, earlier }) {
  const messages = [...earlier, ...unread].map(({ role, text }) => ({ role, text: comparable(text) }));
  // A reply can change the same task twice. Only messages after a pause can justify a restart.
  const resumeFrom = new Map(list.tasks.filter((task) => isPaused(task.status)).map((task) => [task.id, earlier.length]));
  const conversation = { messages, firstNew: earlier.length, resumeFrom };
  const isNewRequest = unread.some((message) => message.role === "user") && !list.tasks.some(isOpen);

  let next = isNewRequest ? { ...list, clearsOnAdd: true } : list;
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
/** @typedef {{ messages: Messages, firstNew: number, resumeFrom: Map<string, number> }} Conversation */

/** @param {TaskList} list @param {Record<string, unknown>} change @param {Conversation} conversation @returns {TaskList} */
function applyChange(list, change, { messages, firstNew, resumeFrom }) {
  switch (change.op) {
    case "add": {
      const startsPaused = isPaused(change.status);
      const quote = findQuote(change.evidence, messages, DECIDING_ROLES, startsPaused ? firstNew : 0);
      const userAsked = messages.some(({ role, text }) => role === "user" && text.includes(quote.text));
      const next = addTask(list, change, userAsked ? "user" : "model");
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
      const from = change.op === "complete" ? 0 : resumeFrom.get(task.id);
      const quote = findQuote(change.evidence, messages, RESULT_ROLES, from ?? (pauses ? firstNew : 0));
      if (pauses) resumeFrom.set(task.id, quote.index + 1);
      return setStatus(list, task, status);
    }
    case "drop":
      findQuote(change.evidence, messages, DECIDING_ROLES);
      return { ...list, tasks: list.tasks.filter((task) => task !== findTask(list, change.id)) };
    default:
      throw new Error(`expected op add, start, block, wait, complete or drop, got ${JSON.stringify(change.op)}`);
  }
}

/** @param {TaskList} list @param {Record<string, unknown>} change @param {Task["source"]} source @returns {TaskList} */
function addTask(list, { subject, status = "pending" }, source) {
  if (typeof subject !== "string" || !subject.trim()) throw new Error("expected a subject, got none");
  if (!isStatus(status)) throw new Error(`expected status ${STATUSES.join(", ")}, got ${JSON.stringify(status)}`);
  const tasks = list.clearsOnAdd ? list.tasks.filter(isOpen) : list.tasks;
  const known = tasks.find((task) => comparable(task.subject) === comparable(subject));
  if (known) throw new Error(`already on the list as #${known.id}`);
  const task = withStatus(tasks, { id: String(list.nextID), subject: oneLine(subject), source }, status);
  return { tasks: [...tasks, task], nextID: list.nextID + 1, clearsOnAdd: false };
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
