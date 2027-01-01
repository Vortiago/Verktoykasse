#!/usr/bin/env node
// Summarises the private log offline. Only an explicit choice of outcome prints commands and reasons.
import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import { reviewPath } from "./activity.ts"
import { isRecommendation, LOG_FILE, logText, type Evaluation } from "./log.ts"
import type { Status } from "./rpc.ts"
import type { Effect } from "./rules.ts"
import type { Verdict } from "./verdict.ts"

const USAGE = `node audit.ts [allow|deny|ask|reply] [--since YYYY-MM-DD] [--action TOOL] [--session ID] [--risk LEVEL] [--limit N]
With no outcome, show counts only. An outcome also shows the last 10 matching entries by default.
Dates start at midnight UTC. Only scored verdicts match --risk low, medium, high or critical.`

const PREVIEW_CHARS = 180

const SOURCES: Record<Exclude<Evaluation["route"], "review">, string> = {
  "read-only": "Read-only",
  "project-edit": "Project edit",
  "allow-rule": "Allow rule",
  ask: "OpenCode ask",
  "prior-deny": "Prior denial",
  "standing-notes": "Standing notes",
  "hook-settings": "Hook settings",
  misconfigured: "Invalid options",
}

// Older reviews have no route, tool call ID or applied effect.
interface Entry {
  time: string
  sessionID: string
  directory?: string
  messageID?: string
  callID?: string
  action: string
  resources: string[]
  reply?: "once" | "always" | "reject"
  mode?: Status["mode"]
  route?: Evaluation["route"]
  configured?: Effect
  effect?: Effect
  applied?: Effect
  attended?: boolean
  verdict?: Partial<Verdict>
  judge?: string
  ask?: string
  failure?: string
  detail?: string
  steps?: { stage: string; model: string; backup?: true }[]
}

function parseEntry(line: string): Entry | undefined {
  try {
    const entry = JSON.parse(line)
    if (typeof entry?.time !== "string" || typeof entry.sessionID !== "string" || typeof entry.action !== "string") return
    if (!Array.isArray(entry.resources) || !entry.resources.every((value: unknown) => typeof value === "string")) return
    if (entry.reply !== undefined) return ["once", "always", "reject"].includes(entry.reply) ? entry : undefined
    if (!["log", "enforce", "misconfigured"].includes(entry.mode)) return
    const effects = ["allow", "deny", "ask"]
    if (effects.includes(entry.configured) && effects.includes(entry.effect) && effects.includes(entry.applied ?? entry.configured)) return entry
  } catch {
    // A writer can still be appending the last line.
  }
}

function source(entry: Entry) {
  if (typeof entry.route === "string" && entry.route !== "review" && Object.hasOwn(SOURCES, entry.route)) return SOURCES[entry.route]
  const steps = Array.isArray(entry.steps) ? entry.steps : []
  const backup = steps.at(-1)?.backup
  if (entry.failure) return backup ? "Backup: no verdict" : "No verdict"
  if (entry.ask) return backup ? "Backup: local check" : "Local check"
  return reviewPath(steps) || "Earlier review"
}

function preview(value: unknown) {
  if (typeof value !== "string") return ""
  const text = logText(value).replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, " ")
  return text.length > PREVIEW_CHARS ? text.slice(0, PREVIEW_CHARS - 1) + "…" : text
}

function describe(entry: Entry, line: number) {
  const { time, action, resources, reply, verdict, effect, configured } = entry
  const result = isRecommendation(entry.mode, entry.route) ? `would ${effect} (kept ${entry.applied ?? configured})` : effect
  const decision = reply ? `OpenCode reply: ${reply}` : `${source(entry)} · ${result}`
  const attempted = Array.isArray(entry.steps) && entry.steps.at(-1)?.model
  const facts = [
    !reply && `configured: ${configured}`, entry.attended === false && "unattended", preview(entry.judge ?? attempted),
    verdict?.risk && `${preview(verdict.risk)} risk`, verdict?.authorization && `${preview(verdict.authorization)} authorisation`,
    verdict && verdict.outcome !== effect && `model: ${preview(verdict.outcome)}`,
  ].filter(Boolean)
  // Provider failures can quote a prompt. Only show the plugin's own diagnosis.
  const reason = entry.failure ? entry.detail : entry.ask ?? verdict?.reason
  return [
    `${preview(time)} · line ${line} · ${decision} · ${preview(action)}: ${preview(resources.join(" | "))}`,
    facts.join(" · "), preview(reason), preview(entry.directory),
    [entry.sessionID, entry.messageID, entry.callID].map(preview).filter(Boolean).join(" · "),
  ].filter(Boolean).join("\n  ")
}

function options() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      action: { type: "string" }, session: { type: "string" }, since: { type: "string" }, risk: { type: "string" },
      limit: { type: "string", default: "10" }, help: { type: "boolean", short: "h" },
    },
  })
  if (values.help) {
    console.log(USAGE)
    process.exit(0)
  }
  const [outcome] = positionals
  const limit = Number(values.limit)
  if (positionals.length && (positionals.length !== 1 || !["allow", "deny", "ask", "reply"].includes(outcome))) throw new Error(USAGE)
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Expected a positive whole number for --limit")
  if (values.since !== undefined) {
    const date = new Date(values.since)
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== values.since) throw new Error("Expected YYYY-MM-DD for --since")
  }
  if (values.risk !== undefined && !["low", "medium", "high", "critical"].includes(values.risk)) throw new Error(USAGE)
  if (values.action === "" || values.session === "") throw new Error(USAGE)
  return { ...values, limit, outcome }
}

function summary() {
  const groups = new Map<string, Record<Effect, number>>()
  const replies = { once: 0, always: 0, reject: 0 }
  let highRiskApprovals = 0
  let lowRiskDenials = 0

  function count(entry: Entry) {
    if (entry.reply) {
      replies[entry.reply]++
      return
    }
    if (!entry.effect) return
    const recommendation = isRecommendation(entry.mode, entry.route)
    const group = `${recommendation ? "Log only" : "Applied"} · ${source(entry)}`
    const counts = groups.get(group) ?? { allow: 0, deny: 0, ask: 0 }
    counts[entry.effect]++
    groups.set(group, counts)
    if (recommendation) return
    if (entry.effect === "allow" && entry.verdict?.risk === "high") highRiskApprovals++
    if (entry.effect === "deny" && entry.verdict?.risk === "low") lowRiskDenials++
  }

  function show() {
    if (groups.size) {
      const width = Math.max(30, ...[...groups.keys()].map((label) => label.length))
      console.log("Auto mode".padEnd(width) + "   Allow    Deny     Ask")
      for (const [group, counts] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
        console.log(group.padEnd(width) + Object.values(counts).map((n) => String(n).padStart(8)).join(""))
      }
    }
    if (highRiskApprovals || lowRiskDenials) {
      console.log(`Applied · High-risk approvals: ${highRiskApprovals} · Low-risk denials: ${lowRiskDenials}`)
    }
    if (Object.values(replies).some(Boolean)) {
      console.log(`OpenCode replies: ${replies.once} once, ${replies.always} always, ${replies.reject} rejected or cancelled`)
    } else if (!groups.size) console.log("No matching entries.")
  }
  return { count, show }
}

async function report() {
  const { session, since, action, risk, limit, outcome } = options()
  const totals = summary()
  const recent: string[] = []
  let line = 0
  let skipped = 0
  const lines = createInterface({ input: createReadStream(LOG_FILE), crlfDelay: Infinity })
  for await (const text of lines) {
    line++
    const entry = parseEntry(text)
    if (!entry) {
      skipped++
      continue
    }
    if (session && entry.sessionID !== session) continue
    if (since && entry.time < since) continue
    if (action && entry.action !== action) continue
    if (risk && entry.verdict?.risk !== risk) continue
    totals.count(entry)
    if (outcome && outcome === (entry.reply ? "reply" : entry.effect)) {
      recent.push(describe(entry, line))
      if (recent.length > limit) recent.shift()
    }
  }
  totals.show()
  if (skipped) console.error(`Unreadable log lines skipped: ${skipped}`)
  if (outcome) console.log(recent.length ? "\n" + recent.reverse().join("\n\n") : `No ${outcome} entries.`)
}

report().catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return console.log("No Auto mode log yet.")
  console.error(error.message)
  process.exitCode = 1
})
