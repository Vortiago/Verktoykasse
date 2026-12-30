// The sidebar keeps open work above recent results. Older results remain available on demand.
import { isOpen, newestCompletions } from "../../jobs/tasklist/tasks.js"
import type { WireList, WireTask } from "./rpc.ts"

const RECENT_COMPLETIONS = 5

// Tasks stay in creation order. A new first task means the previous list has no tasks left.
export function taskListKey(list?: WireList, previous?: WireList, key?: string) {
  const first = list?.tasks[0]?.id
  return previous?.tasks.some(task => task.id === first) ? key : first
}

export function sidebarTasks(tasks: readonly WireTask[]) {
  const open = tasks.filter(isOpen)
  const completed = newestCompletions(tasks)
  return {
    visible: [...open, ...completed.slice(0, RECENT_COMPLETIONS)],
    older: completed.slice(RECENT_COMPLETIONS),
  }
}
