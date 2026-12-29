// Claude Code reads this contract alone, so it repeats the types it needs.
export interface SummaryView {
  data: {
    headline: string
    pitch: string
    markdown?: boolean
    results?: { scope?: string, columns: string[], rows: string[][] }
  } | null
  cursor?: string
  busy: boolean
  problem?: string
  updatedAt?: number
  checkedAt?: number
}

declare module "claude-code" {
  interface PluginState {
    "summary-sidecar": { view: Shaped<SummaryView | null> }
  }
}
