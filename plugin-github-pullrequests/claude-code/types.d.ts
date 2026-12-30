// Claude Code reads this contract alone, so it repeats the types it needs.
export interface PullRequestsView {
  requests: Record<string, {
    pullRequest: { url: string, title: string, state: "open" | "draft" | "merged" | "abandoned" }
    notified: string[]
    pending: ({ id: string, kind: "review" | "merged" | "abandoned" } | { id: string, kind: "ci", name: string, jobID?: string })[]
  }>
  candidates: Record<string, { startedAt: number, returnedAt: number }>
  problem?: string
}

declare module "claude-code" {
  interface PluginState {
    "pullrequests-sidecar": { view: Shaped<PullRequestsView | null>; isOlderShown: boolean }
  }
}
