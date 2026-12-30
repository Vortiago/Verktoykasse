// Tells one task list from the next, so the open group of older tasks closes with its list.
import type { WireList } from "./rpc.ts"

// Tasks stay in creation order. A new first task means the previous list has no tasks left.
export function taskListKey(list?: WireList, previous?: WireList, key?: string) {
  const first = list?.tasks[0]?.id
  return previous?.tasks.some(task => task.id === first) ? key : first
}
