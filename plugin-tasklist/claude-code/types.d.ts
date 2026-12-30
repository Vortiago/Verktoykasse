// Claude Code reads this contract alone, so it repeats the types it needs.
export interface TaskListView {
  data: {
    list: {
      tasks: {
        id: string
        subject: string
        status: "pending" | "in_progress" | "blocked" | "waiting" | "completed"
        source: "user" | "model"
        completionOrder?: number
      }[]
      nextID: number
    }
    isWaitingOnUser: boolean
    isWaitingOnBackground: boolean
  }
  cursor?: string
  busy: boolean
  problem?: string
  updatedAt?: number
  checkedAt?: number
}

declare module "claude-code" {
  interface PluginState {
    "tasklist-sidecar": { view: Shaped<TaskListView | null>; isOlderShown: boolean }
  }
}
