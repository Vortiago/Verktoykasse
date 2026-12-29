// How a list looks in every tool: open work first, then recent results, with older ones on demand.
import { isOpen, newestCompletions } from "./tasks.js";

const RECENT_COMPLETIONS = 5;

/** @type {Readonly<Record<import("./tasks.js").Status, string>>} */
export const MARKS = { pending: "⬜", in_progress: "🔄", blocked: "🚫", waiting: "⏳", completed: "✅" };

/** @template {Pick<import("./tasks.js").Task, "status" | "completionOrder">} T @param {readonly T[]} tasks */
export function groupTasks(tasks) {
  const completed = newestCompletions(tasks);
  return {
    visible: [...tasks.filter(isOpen), ...completed.slice(0, RECENT_COMPLETIONS)],
    older: completed.slice(RECENT_COMPLETIONS),
  };
}
