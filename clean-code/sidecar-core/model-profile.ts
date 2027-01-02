// canonical source: sidecar-core/model-profile.ts@e86404f sha256:dd4302a8229bf8a609f83a82c002ea91ea0e55b657da033371e1f79bb9286dfc - @generated vendored copy, do not edit here
// Resolve a sidecar's model options once, before any request can send source to a provider.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type Model = { providerID: string, id: string, variant?: string }
export type Tier = { model?: Model, timeoutMs: number, schedule?: Schedule }
export type Profile = { primary: Tier, backups: Tier[], allowedProviders?: string[] }
type Options = Readonly<Record<string, unknown>>
type Window = { day: string, start: string, end: string, model: Model, window: number }
type Schedule = { clock: Intl.DateTimeFormat, windows: Window[], labels: string[] }
export type TierSummary = { model: string, timeoutMs: number, windows?: string[], window?: number }

// Limit automatic retries to two explicitly configured destinations.
const MAX_BACKUPS = 2
const TIER_KEYS = ["model", "timeoutMs", "schedule"]
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]

function record(value: unknown, label: string, keys: string[]): Options {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`expected ${label} to be an object`)
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error(`expected only ${keys.join(", ")} in ${label}`)
  return value as Options
}

function parseModel(value: unknown): Model {
  const match = typeof value === "string" && /^([^/#\s]+)\/([^/#\s]+(?:\/[^/#\s]+)*)(?:#([^/#\s]+))?$/.exec(value)
  if (!match) throw new Error('expected a model as "provider/model" or "provider/model#variant"')
  const [, providerID, id, variant] = match
  return variant ? { providerID, id, variant } : { providerID, id }
}

export function modelName(model?: Model) {
  if (!model) return "session"
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

function time(value: unknown): value is string {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
}

function expandWindow(item: unknown, index: number, timeZone: string) {
  const { days, start, end, model } = record(item, "window", ["days", "start", "end", "model"])
  if (!Array.isArray(days) || !days.length || !days.every(day => DAYS.includes(day))) {
    throw new Error(`expected window days from ${DAYS.join(", ")}`)
  }
  if (!time(start) || !time(end) || start === end) throw new Error("expected distinct start and end times in HH:mm")
  const target = { model: parseModel(model), window: index + 1 }
  const ranges: Window[] = []
  for (const day of days) {
    ranges.push({ day, start, end: end < start ? "24:00" : end, ...target })
    if (end < start && end !== "00:00") {
      const next = DAYS[(DAYS.indexOf(day) + 1) % DAYS.length]
      ranges.push({ day: next, start: "00:00", end, ...target })
    }
  }
  return { ranges, label: `${days.join(", ")} ${start}–${end} ${timeZone}: ${modelName(target.model)}` }
}

function scheduleFor(value: unknown): Schedule {
  const { timeZone, windows } = record(value, "schedule", ["timeZone", "windows"])
  if (typeof timeZone !== "string") throw new Error("expected schedule.timeZone")
  if (!Array.isArray(windows) || !windows.length) throw new Error("expected schedule.windows to be a non-empty list")
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  })
  const expanded = windows.map((item, index) => expandWindow(item, index, timeZone))
  const ranges = expanded.flatMap(window => window.ranges)
  ranges.sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start))
  for (let i = 1; i < ranges.length; i++) {
    const previous = ranges[i - 1]
    if (previous.day === ranges[i].day && previous.end > ranges[i].start) {
      throw new Error(`schedule windows ${previous.window} and ${ranges[i].window} overlap on ${previous.day}`)
    }
  }
  return { clock, windows: ranges, labels: expanded.map(window => window.label) }
}

export function modelAt(tier: Tier, session?: Model, now = Date.now()): { model?: Model, window?: number } {
  if (tier.schedule) {
    const { clock, windows } = tier.schedule
    const { weekday, hour, minute } = Object.fromEntries(clock.formatToParts(now).map(part => [part.type, part.value]))
    const time = `${hour}:${minute}`
    const match = windows.find(({ day, start, end }) => weekday === day && time >= start && time < end)
    if (match) return { model: match.model, window: match.window }
  }
  return { model: tier.model ?? session }
}

export function describeRoute(profile: Profile, now = Date.now()): TierSummary[] {
  return [profile.primary, ...profile.backups].map(tier => {
    const summary: TierSummary = { model: modelName(tier.model), timeoutMs: tier.timeoutMs }
    if (tier.schedule) {
      summary.windows = tier.schedule.labels
      const { window } = modelAt(tier, undefined, now)
      if (window) summary.window = window
    }
    return summary
  })
}

function tier(options: Options, defaultMs: number): Tier {
  const { model, timeoutMs = defaultMs } = options
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) {
    throw new Error("expected timeoutMs to be a positive integer in the timer range")
  }
  const schedule = options.schedule === undefined ? undefined : scheduleFor(options.schedule)
  return { model: model === "session" ? undefined : parseModel(model), timeoutMs, schedule }
}

function selectedProfile(profile: unknown, profiles: Options): Options {
  if (profile === undefined) return { model: "session" }
  if (typeof profile !== "string" || !profile.trim() || !Object.hasOwn(profiles, profile)) {
    throw new Error("expected a known model profile")
  }
  return record(profiles[profile], "profile", [...TIER_KEYS, "backups", "allowedProviders"])
}

function providers(value: unknown): string[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || !value.every(id => typeof id === "string" && /^[^*/#\s]+$/.test(id))) {
    throw new Error("expected exact provider IDs in allowedProviders")
  }
  return value
}

export function modelProfile(options: Options, defaults: { timeoutMs: number }, profiles: Options = {}): Profile {
  const selected = selectedProfile(options.profile, profiles)
  const { backups: inherited = [] } = selected
  const { model = selected.model, timeoutMs = selected.timeoutMs, backups = inherited } = options
  const { schedule = options.model === undefined ? selected.schedule : undefined } = options
  if (!Array.isArray(backups) || backups.length > MAX_BACKUPS) throw new Error("expected a list of at most two backups")
  const shared = providers(selected.allowedProviders)
  const project = providers(options.allowedProviders)
  return {
    allowedProviders: shared && project ? shared.filter(id => project.includes(id)) : shared ?? project,
    primary: tier({ model, timeoutMs, schedule }, defaults.timeoutMs),
    backups: backups.map(value => {
      const backup = record(value, "backup", TIER_KEYS)
      if (backup.model === "session") throw new Error("expected an explicit backup model")
      return tier(backup, defaults.timeoutMs)
    }),
  }
}

function parseProfiles(text: string): Options {
  let profiles: unknown
  try {
    profiles = JSON.parse(text)
  } catch {
    throw new Error("expected valid JSON in sidecar-profiles.json")
  }
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) throw new Error("expected named model profiles")
  return profiles as Options
}

export function loadModelProfile(options: Options, defaults: { timeoutMs: number }, configHome = process.env.XDG_CONFIG_HOME) {
  if (options.profile === undefined) return modelProfile(options, defaults)
  const path = join(configHome || join(homedir(), ".config"), "opencode", "sidecar-profiles.json")
  return modelProfile(options, defaults, parseProfiles(readFileSync(path, "utf8")))
}
