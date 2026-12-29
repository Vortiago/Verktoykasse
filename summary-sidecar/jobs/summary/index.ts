// A read-only sidecar job. One reply replaces the headline, pitch and measurements together.
import type { Job } from "../../sidecar-core/sidecar.js"
import { readPitch, visiblePitch } from "./pitch.ts"
import { buildPrompt, evidence } from "./prompt.ts"

export interface Results {
  scope?: string
  columns: string[]
  rows: string[][]
}

export interface Summary {
  headline: string
  pitch: string
  markdown?: boolean
  results?: Results
}

const MAX_METRICS = 4

function line(value: unknown, max: number): string {
  if (typeof value !== "string") throw new Error("Expected plain text")
  const text = value.replace(/[\s\p{Cc}]+/gu, " ").trim()
  if (!text || text.length > max) throw new Error(`Expected 1 to ${max} characters, got ${text.length}`)
  return text
}

function plainSummary(summary: Summary | null, latest: ReturnType<typeof readPitch>) {
  if (!summary?.markdown) return summary
  const pitch = summary.pitch === latest.pitch ? latest.text : visiblePitch(summary.pitch)
  return { ...summary, pitch }
}

function readResults(value: unknown): Results {
  if (!value || typeof value !== "object") throw new Error("Expected a results table")
  const { scope, columns, rows } = value as Record<string, unknown>
  if (!Array.isArray(columns) || columns.length < 1 || columns.length > 2) throw new Error("Expected one or two columns")
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_METRICS) throw new Error("Expected one to four rows")
  return {
    ...(scope == null ? {} : { scope: line(scope, 64) }),
    columns: columns.map(name => line(name, 32)),
    rows: rows.map(row => {
      if (!Array.isArray(row) || row.length !== columns.length + 1) throw new Error("Expected a label and one value per column")
      return row.map(cell => line(cell, 40))
    }),
  }
}

const figures = (text: string) => text.match(/[+\-−]?\d+(?:[.,]\d+)*%?/g) ?? []

function copiedMeasurement(text: string, value: string) {
  if (!/\d/.test(value)) return false
  // A substring could lose a minus sign or turn milliseconds into metres.
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\p{L}\\d.+−-])${literal}(?![\\p{L}\\d%/]|[.,]\\d)`, "u").test(text)
}

const hasKnownFigures = (value: unknown, source: string) => {
  const known = new Set(figures(source))
  return figures(JSON.stringify(value)).every(figure => known.has(figure))
}

/** The table is an extra. What the conversation does not confirm is left out, and the pitch stays. */
function confirmedResults(value: unknown, source: string): Results | undefined {
  let results
  try {
    results = readResults(value)
  } catch {
    return
  }
  const { rows, ...heading } = results
  if (!hasKnownFigures(heading, source)) return
  const text = source.replace(/\s+/g, " ")
  const confirmed = rows.filter(([label, ...values]) =>
    hasKnownFigures(label, source) && values.every(cell => copiedMeasurement(text, cell)))
  return confirmed.length ? { ...heading, rows: confirmed } : undefined
}

export const summaryJob: Job<Summary | null> = {
  // The prompt selects the newest evidence. Replaying old batches would cost extra calls per turn.
  maxUnreadChars: Infinity,
  emptyData: () => null,
  openItems: () => "",
  buildPrompt,
  applyReply(previous, reply, look) {
    if (reply.unchanged === true) {
      if (!previous) throw new Error("No previous summary to keep")
      return { data: previous, report: "unchanged", reminder: null }
    }
    const parsed = readPitch(reply.pitch)
    const { text, ...pitch } = parsed
    const headline = line(reply.headline, 72)
    const source = evidence(plainSummary(previous, parsed), look)
    if (!hasKnownFigures([headline, text], source)) throw new Error("Unsupported figure in the headline or pitch")
    const results = confirmedResults(reply.results, source)
    const data: Summary = { headline, ...pitch, ...(results ? { results } : {}) }
    return { data, report: "updated", reminder: null }
  },
}
