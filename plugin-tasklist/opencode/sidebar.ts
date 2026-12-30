// One watch owns the list and the actions for the session on screen.
import type { Plugin } from "@opencode/plugin/tui"
import { isOpen } from "../jobs/tasklist/tasks.js"
import { createSendAction } from "../send-open.ts"
import { runRequest } from "../sidecar-core/request.ts"
import { watchSession } from "../sidecar-core/watch.ts"
import { TasklistSidecar, type WireList } from "./rpc.ts"

// The server acknowledges a click before the model runs. Give it as long as a list read.
const ACTION_TIMEOUT_MS = 10_000

export interface TaskView extends WireList {
  sending?: boolean
}

// Tasks stay in creation order. A new first task means the previous list has no tasks left.
export function taskListKey(list?: WireList, previous?: WireList, key?: string) {
  const first = list?.tasks[0]?.id
  return previous?.tasks.some(task => task.id === first) ? key : first
}

export function watchTasks(
  context: Plugin.Context,
  sessionID: string,
  location: { directory: string },
  show: (view: TaskView) => void,
) {
  const rpc = context.client.rpc(TasklistSidecar)
  const lifetime = new AbortController()
  const send = createSendAction()
  let current: WireList | undefined
  let refreshing = false

  function publish() {
    if (current) show({ ...current, refreshing: refreshing || current.refreshing, sending: send.sending })
  }

  function request<T>(call: (options: { location: typeof location, signal: AbortSignal }) => Promise<T>) {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(ACTION_TIMEOUT_MS)])
    return runRequest(signal, () => call({ location, signal }))
  }

  const watch = watchSession({
    data: context.data,
    updates: rpc.events,
    sessionID,
    directory: location.directory,
    read: signal => runRequest(signal, () => rpc.list({ sessionID }, { location, signal })) as Promise<WireList>,
    show(list) {
      current = list
      publish()
    },
    lost() {
      if (current) current = { ...current, refreshing: false, updating: false, problem: "Could not reach the task list." }
      publish()
    },
  })

  async function refresh() {
    if (!current || refreshing || current.refreshing) return
    refreshing = true
    publish()
    try {
      await request(options => rpc.refresh({ sessionID }, options))
      if (current) await watch.refresh()
    } catch {
      if (current) context.ui.toast.show({ variant: "error", message: "Could not refresh the task list." })
    } finally {
      refreshing = false
      publish()
    }
  }

  async function submit() {
    try {
      const { count } = await request(options => rpc.sendOpen({ sessionID }, options)) as { count: number }
      if (!current) return false
      if (!count) {
        context.ui.toast.show({ variant: "info", message: "No open tasks to send." })
        await watch.refresh()
        return false
      }
      context.ui.toast.show({ variant: "success", message: `Requested an update on ${count} open ${count === 1 ? "task" : "tasks"}.` })
      return true
    } catch {
      if (current) context.ui.toast.show({ variant: "error", message: "Could not send open tasks to the main agent." })
      return false
    }
  }

  return {
    refresh,
    async sendOpen() {
      if (current?.tasks.some(isOpen)) await send.run(submit, publish)
    },
    dispose() {
      current = undefined
      lifetime.abort()
      watch.dispose()
    },
  }
}
