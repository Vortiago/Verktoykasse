// The task list, and the only way it changes: a list of changes, each checked before it applies.
import { shorten } from "../../core/transcript.js";

/** @typedef {import("../../core/sidecar.js").Message} Message */
/** @typedef {import("../../core/sidecar.js").Role} Role */
/** @typedef {"pending" | "in_progress" | "completed"} Status */
/** `source` says who wanted the task: the user asked for it, or the main model planned it. */
/** @typedef {{ id: string, subject: string, status: Status, source: "user" | "model" }} Task */
/** `clearsOnAdd` is true once the user speaks while nothing is open: the next task starts a new list. */
/** @typedef {{ tasks: Task[], nextID: number, clearsOnAdd: boolean }} TaskList */
/** @typedef {{ change: unknown, reason: string }} Rejection */

const STATUSES = ["pending", "in_progress", "completed"];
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
  const conversation = [...earlier, ...unread].map(({ role, text }) => ({ role, text: comparable(text) }));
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

/** @typedef {{ role: Role, text: string }[]} Conversation Its text is `comparable`. */

/** @param {TaskList} list @param {Record<string, unknown>} change @param {Conversation} conversation @returns {TaskList} */
function applyChange(list, change, conversation) {
  switch (change.op) {
    case "add": {
      const role = findQuotedRole(change.evidence, conversation, DECIDING_ROLES);
      return addTask(list, change, role === "user" ? "user" : "model");
    }
    case "start":
      findQuotedRole(change.evidence, conversation, RESULT_ROLES);
      return setStatus(list, change.id, "in_progress");
    case "complete":
      findQuotedRole(change.evidence, conversation, RESULT_ROLES);
      return setStatus(list, change.id, "completed");
    case "drop":
      findQuotedRole(change.evidence, conversation, DECIDING_ROLES);
      return { ...list, tasks: list.tasks.filter((task) => task !== findTask(list, change.id)) };
    default:
      throw new Error(`expected op add, start, complete or drop, got ${JSON.stringify(change.op)}`);
  }
}

/** @param {TaskList} list @param {Record<string, unknown>} change @param {Task["source"]} source @returns {TaskList} */
function addTask(list, { subject, status = "pending" }, source) {
  if (typeof subject !== "string" || !subject.trim()) throw new Error("expected a subject, got none");
  if (!isStatus(status)) throw new Error(`expected status ${STATUSES.join(", ")}, got ${JSON.stringify(status)}`);
  const tasks = list.clearsOnAdd ? list.tasks.filter(isOpen) : list.tasks;
  const known = tasks.find((task) => comparable(task.subject) === comparable(subject));
  if (known) throw new Error(`already on the list as #${known.id}`);
  /** @type {Task} */
  const task = { id: String(list.nextID), subject: oneLine(subject), status, source };
  return { tasks: [...tasks, task], nextID: list.nextID + 1, clearsOnAdd: false };
}

/** @param {TaskList} list @param {unknown} id @param {Status} status @returns {TaskList} */
function setStatus(list, id, status) {
  const target = findTask(list, id);
  return { ...list, tasks: list.tasks.map((task) => (task === target ? { ...task, status } : task)) };
}

/** @param {TaskList} list @param {unknown} id */
function findTask(list, id) {
  const task = list.tasks.find((candidate) => candidate.id === String(id).replace(/^#/, ""));
  if (!task) throw new Error(`expected the id of a task, got ${JSON.stringify(id)}`);
  return task;
}

/** The first of `roles` that wrote the quote. @param {unknown} evidence @param {Conversation} conversation @param {Role[]} roles */
function findQuotedRole(evidence, conversation, roles) {
  const quote = typeof evidence === "string" ? comparable(evidence) : "";
  const role = roles.find((candidate) =>
    conversation.some((message) => message.role === candidate && message.text.includes(quote)),
  );
  if (!quote || !role) {
    throw new Error(`expected evidence quoted from ${roles.join(", ")}, got ${JSON.stringify(evidence)}`);
  }
  return role;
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
const isStatus = (value) => typeof value === "string" && STATUSES.includes(value);

/** @param {unknown} value @returns {Record<string, unknown>} */
function asRecord(value) {
  if (value === null || typeof value !== "object") throw new Error(`expected a change, got ${JSON.stringify(value)}`);
  return /** @type {Record<string, unknown>} */ (value);
}
