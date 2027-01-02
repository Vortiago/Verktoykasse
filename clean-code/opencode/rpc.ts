// Only the session ID travels in events. The terminal reads the latest review from its own location.
import type { Finding, ReviewResult } from "./reviewer.ts"
import type { Attempt } from "../sidecar-core/model-run.ts"
import type { TierSummary } from "../sidecar-core/model-profile.ts"

// The terminal gives the server time to compare files before recovering a missed status update.
export const COMPARISON_TIMEOUT_MS = 15_000

export function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "�")
}

export function wasSent({ outcome }: Attempt) {
  return outcome !== "blocked" && outcome !== "incompatible"
}

export type Resolution = "resolved" | "open" | "unverified"
export type RecheckCounts = Record<Resolution, number>
export type Outcome = ReviewResult["state"] | "baseline" | "no-changes" | "delivery-failed" | Resolution

export function isResolution(state: unknown): state is Resolution {
  return state === "resolved" || state === "open" || state === "unverified"
}

export function resolutionOf({ open, unverified }: RecheckCounts): Resolution {
  if (unverified) return "unverified"
  return open ? "open" : "resolved"
}

export function countResolutions(total: number, findings: Status["findings"] = []): RecheckCounts {
  const resolved = findings.filter(item => item.resolution === "resolved").length
  const open = findings.filter(item => item.resolution === "open").length
  // A finding without a readable change has no live details, but still counts.
  return { resolved, open, unverified: total - resolved - open }
}

// Only these reasons can enter history. A provider error or a prompt must never become a reason.
export const cancellation = {
  "new-request": "A newer request started.",
  evidence: "The files or read permissions changed.",
  child: "A child session was still busy.",
  resumed: "The session changed or resumed work.",
  notice: "A new message entered the queue.",
}
export type CancelReason = keyof typeof cancellation

export type HistoryEntry = {
  finishedAt: number
  durationMs: number
  state: Outcome
  model: string
  modelCalls: number
  findingCount: number
  recheck?: RecheckCounts
  tier?: number
  fileCount?: number
  addedLines?: number
  lookups?: number
  cancelReason?: CancelReason
}

export interface Status {
  state: "idle" | "pending" | "running" | "overdue" | Outcome
  model: string
  attempts?: Attempt[]
  route?: TierSummary[]
  durationMs: number
  remainingMs?: number
  backgroundCount?: number
  cancelReason?: CancelReason
  phase?: "model" | "lookup" | "verify" | "delivery"
  // Offset from the review start. The terminal and server need not share a clock.
  callStartedMs?: number
  lookups?: number
  files: string[]
  additions?: Record<string, number>
  findings: (Omit<Finding, "quote"> & { resolution?: Resolution })[]
  recheck?: RecheckCounts
  historyEnabled?: boolean
  history?: HistoryEntry[]
  historyUnavailable?: boolean
}

export function reviewCounts({ additions, files, lookups }: Status) {
  if (!additions) return {}
  const addedLines = Object.values(additions).reduce((total, lines) => total + lines, 0)
  return { fileCount: files.length, addedLines, lookups }
}

const text = { type: "string" } as const
const count = { type: "integer", minimum: 0 } as const
const recheck = {
  type: "object", properties: { resolved: count, open: count, unverified: count },
  required: ["resolved", "open", "unverified"], additionalProperties: false,
} as const
const session = { type: "object", properties: { sessionID: text }, additionalProperties: false } as const
const entry = {
  type: "object",
  properties: {
    finishedAt: count, durationMs: count, state: text, model: text, modelCalls: count, findingCount: count,
    tier: count, fileCount: count, addedLines: count, lookups: count, cancelReason: text, recheck,
  },
  required: ["finishedAt", "durationMs", "state", "model", "modelCalls", "findingCount"],
  additionalProperties: false,
} as const
const attempt = {
  type: "object",
  properties: {
    tier: count, model: text, window: count, reason: text, outcome: text, durationMs: count,
    inputTokens: count, outputTokens: count,
  },
  required: ["tier", "model", "reason", "outcome", "durationMs"],
  additionalProperties: false,
} as const
const tier = {
  type: "object",
  properties: { model: text, timeoutMs: count, windows: { type: "array", items: text }, window: count },
  required: ["model", "timeoutMs"],
  additionalProperties: false,
} as const
const finding = {
  type: "object",
  properties: { path: text, line: { type: "integer" }, rule: text, reason: text, fix: text, resolution: text },
  required: ["path", "line", "rule", "reason", "fix"],
  additionalProperties: false,
} as const

export const ReviewRPC = {
  id: "clean-code-review",
  methods: {
    status: {
      input: { ...session, properties: { ...session.properties, includeHistory: { type: "boolean" } } },
      output: {
        type: "object",
        properties: {
          state: text, model: text, durationMs: { type: "number" }, remainingMs: { type: "number" },
          backgroundCount: count, phase: text, callStartedMs: { type: "number" }, lookups: count, cancelReason: text, recheck,
          attempts: { type: "array", items: attempt },
          route: { type: "array", items: tier },
          additions: { type: "object", additionalProperties: count },
          files: { type: "array", items: text }, findings: { type: "array", items: finding },
          historyEnabled: { type: "boolean" }, history: { type: "array", items: entry }, historyUnavailable: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  },
  events: { updated: { schema: { ...session, required: ["sessionID"] } } },
} as const
