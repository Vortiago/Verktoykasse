// The task list, and the only way it changes: a list of changes, each checked before it applies.

/** @typedef {import("../../core/sidecar.js").Message} Message */
/** @typedef {"pending" | "in_progress" | "completed"} Status */
/** `source` says who wanted the task: the user asked for it, or the main model planned it. */
/** @typedef {{ id: string, subject: string, status: Status, source: "user" | "model" }} Task */
/** @typedef {{ tasks: Task[], nextID: number }} TaskList */
/** @typedef {{ change: unknown, reason: string }} Rejection */

const STATUSES = ["pending", "in_progress", "completed"];

/** @returns {TaskList} */
export const emptyList = () => ({ tasks: [], nextID: 1 });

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
  const conversation = [...earlier, ...unread]
    .filter((message) => message.role !== "reminder")
    .map((message) => comparable(message.text))
    .join("\n");
  const isNewRequest = unread.some((message) => message.role === "user");

  let next = list;
  /** @type {unknown[]} */
  const applied = [];
  /** @type {Rejection[]} */
  const rejected = [];
  for (const change of changes) {
    try {
      const fields = asRecord(change);
      requireEvidence(fields.evidence, conversation);
      next = applyChange(isNewRequest && fields.op === "add" ? withoutFinishedList(next, list) : next, fields);
      applied.push(change);
    } catch (error) {
      rejected.push({ change, reason: /** @type {Error} */ (error).message });
    }
  }
  return { list: next, applied, rejected };
}

/** @param {TaskList} list @param {Record<string, unknown>} change @returns {TaskList} */
function applyChange(list, change) {
  switch (change.op) {
    case "add":
      return addTask(list, change);
    case "start":
      return setStatus(list, change.id, "in_progress");
    case "complete":
      return setStatus(list, change.id, "completed");
    case "drop":
      return { ...list, tasks: list.tasks.filter((task) => task !== findTask(list, change.id)) };
    default:
      throw new Error(`expected op add, start, complete or drop, got ${JSON.stringify(change.op)}`);
  }
}

/** @param {TaskList} list @param {Record<string, unknown>} change @returns {TaskList} */
function addTask(list, { subject, source, status = "pending" }) {
  if (typeof subject !== "string" || !subject.trim()) throw new Error("expected a subject, got none");
  if (source !== "user" && source !== "model") {
    throw new Error(`expected source user or model, got ${JSON.stringify(source)}`);
  }
  if (!isStatus(status)) throw new Error(`expected status ${STATUSES.join(", ")}, got ${JSON.stringify(status)}`);
  const known = list.tasks.find((task) => comparable(task.subject) === comparable(subject));
  if (known) throw new Error(`already on the list as #${known.id}`);
  /** @type {Task} */
  const task = { id: String(list.nextID), subject: subject.trim(), status, source };
  return { tasks: [...list.tasks, task], nextID: list.nextID + 1 };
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

/** Clears only what was finished before this look. @param {TaskList} current @param {TaskList} before */
function withoutFinishedList(current, before) {
  if (before.tasks.some(isOpen)) return current;
  const finishedIDs = new Set(before.tasks.map((task) => task.id));
  return { ...current, tasks: current.tasks.filter((task) => isOpen(task) || !finishedIDs.has(task.id)) };
}

/** @param {unknown} evidence @param {string} conversation */
function requireEvidence(evidence, conversation) {
  const quote = typeof evidence === "string" ? comparable(evidence) : "";
  if (!quote || !conversation.includes(quote)) {
    throw new Error(`expected evidence quoted from the conversation, got ${JSON.stringify(evidence)}`);
  }
}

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
