// A read-only sidecar job. One reply replaces the headline, pitch and measurements together.
import type { Job } from "../../sidecar-core/sidecar.js"
import { readPitch, visiblePitch } from "./pitch.ts"
import { buildPrompt, evidence } from "./prompt.ts"

/** Many short turns share one check. A manual refresh does not wait. */
export const CHECK_INTERVAL_MS = 5 * 60_000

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

function plainLine(value: unknown, max: number) {
  if (typeof value !== "string") return
  const text = value.replace(/[\s\p{Cc}]+/gu, " ").trim()
  return text && text.length <= max ? text : undefined
}

function plainSummary(summary: Summary | null, latest: ReturnType<typeof readPitch>) {
  if (!summary?.markdown) return summary
  const pitch = summary.pitch === latest.pitch ? latest.text : visiblePitch(summary.pitch)
  return { ...summary, pitch }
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

/** The table is an extra. What is malformed or not confirmed by the conversation is left out, and the pitch stays. */
function confirmedResults(value: unknown, source: string): Results | undefined {
  const { scope, columns, rows } = (value ?? {}) as Record<string, unknown>
  if (!Array.isArray(columns) || columns.length < 1 || columns.length > 2) return
  if (!Array.isArray(rows) || rows.length > MAX_METRICS) return
  const heading = [...columns.map(name => plainLine(name, 32)), ...(scope == null ? [] : [plainLine(scope, 64)])]
  if (!isComplete(heading) || !hasKnownFigures(heading, source)) return

  const text = source.replace(/\s+/g, " ")
  const confirmed = rows.flatMap(row => {
    const cells = Array.isArray(row) ? row.map(cell => plainLine(cell, 40)) : []
    if (cells.length !== columns.length + 1 || !isComplete(cells)) return []
    const [label, ...values] = cells
    return hasKnownFigures(label, source) && values.every(cell => copiedMeasurement(text, cell)) ? [cells] : []
  })
  if (!confirmed.length) return
  return { ...(scope == null ? {} : { scope: heading[columns.length] }), columns: heading.slice(0, columns.length), rows: confirmed }
}

const isComplete = (lines: (string | undefined)[]): lines is string[] => !lines.includes(undefined)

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
    const headline = plainLine(reply.headline, 72)
    if (!headline) throw new Error("Expected a headline of 1 to 72 characters")
    const source = evidence(plainSummary(previous, parsed), look)
    if (!hasKnownFigures([headline, text], source)) throw new Error("Unsupported figure in the headline or pitch")
    const results = confirmedResults(reply.results, source)
    const data: Summary = { headline, ...pitch, ...(results ? { results } : {}) }
    return { data, report: "updated", reminder: null }
  },
}
