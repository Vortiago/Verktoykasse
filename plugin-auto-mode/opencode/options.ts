// The plugin's options, from the `options` object in opencode.jsonc.

export interface Options {
  /** Null sends every reviewed call straight to Full. */
  quickModel: string | null
  /** Both passes accept `provider/model` or `provider/model#effort`. */
  fullModel: string
  /** Only a model timeout can send the review to this provider. */
  backupModel?: string
  backupTimeoutMs?: number
  /** `log` previews the reviewer's decision. `enforce` applies it. */
  mode: "log" | "enforce"
  /** Writes decision history to disk. The activity dialog works in either case. */
  logging: boolean
  /** False when nobody can answer a prompt. A call that would ask is then denied. */
  attended: boolean
  /** Reviews a shell command even when a rule allows it. Read-only commands still run. */
  classifyAllShell: boolean
  timeoutMs: number
}

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

const DEFAULT_QUICK_MODEL = "openai/gpt-6.2-sol#low"
const DEFAULT_FULL_MODEL = "openai/gpt-6.2-sol#medium"
const DEFAULT_TIMEOUT_MS = 60_000
const WITH_BACKUP_TIMEOUT_MS = 180_000
// A larger delay makes setTimeout fire after one millisecond and can trigger a paid review.
const MAX_TIMEOUT_MS = 2_147_483_647

function checkedModel(option: string, value: unknown) {
  if (typeof value !== "string") throw new Error(`expected ${option} as text, got ${JSON.stringify(value)}`)
  parseModel(value)
  return value
}

function checkedTimeout(option: string, value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new Error(`expected ${option} as whole milliseconds from 1 to ${MAX_TIMEOUT_MS}, got ${JSON.stringify(value)}`)
  }
  return value
}

function backupOptions({ backupModel, backupTimeoutMs = WITH_BACKUP_TIMEOUT_MS }: Readonly<Record<string, unknown>>) {
  if (backupModel === undefined || backupModel === null) return
  return {
    backupModel: checkedModel("backupModel", backupModel),
    backupTimeoutMs: checkedTimeout("backupTimeoutMs", backupTimeoutMs),
  }
}

function quickModelFor(input: Readonly<Record<string, unknown>>, fullModel: string) {
  const { quickModel, quickPass, quickVariant } = input
  if (quickPass !== undefined && typeof quickPass !== "boolean") {
    throw new Error(`expected quickPass as true or false, got ${JSON.stringify(quickPass)}`)
  }
  if (quickVariant !== undefined && (typeof quickVariant !== "string" || !/^[\w.-]+$/.test(quickVariant))) {
    throw new Error(`expected quickVariant as a variant name, got ${JSON.stringify(quickVariant)}`)
  }
  if (quickPass === false || quickModel === null) return null
  if (quickModel !== undefined) return checkedModel("quickModel", quickModel)
  // Older entries opt in to Quick and inherit the selected effort unless they override it.
  const legacy = input.model !== undefined && input.fullModel === undefined
  if (legacy && !quickPass) return null
  if (quickVariant) return `${fullModel.split("#")[0]}#${quickVariant}`
  return legacy || fullModel !== DEFAULT_FULL_MODEL ? fullModel : DEFAULT_QUICK_MODEL
}

export function resolveOptions(input: Readonly<Record<string, unknown>>): Options {
  const backup = backupOptions(input)
  const {
    model = DEFAULT_FULL_MODEL,
    fullModel: selected = model,
    mode = "log",
    logging = mode === "log",
    attended = true,
    classifyAllShell = false,
    timeoutMs = backup ? WITH_BACKUP_TIMEOUT_MS : DEFAULT_TIMEOUT_MS,
  } = input
  const fullModel = checkedModel("fullModel", selected)
  const quickModel = quickModelFor(input, fullModel)
  if (mode !== "log" && mode !== "enforce") {
    throw new Error(`expected mode "log" or "enforce", got ${JSON.stringify(mode)}`)
  }
  if (typeof logging !== "boolean") {
    throw new Error(`expected logging as true or false, got ${JSON.stringify(logging)}`)
  }
  if (typeof attended !== "boolean") {
    throw new Error(`expected attended as true or false, got ${JSON.stringify(attended)}`)
  }
  if (typeof classifyAllShell !== "boolean") {
    throw new Error(`expected classifyAllShell as true or false, got ${JSON.stringify(classifyAllShell)}`)
  }
  return {
    quickModel, fullModel, mode, logging, attended, classifyAllShell,
    timeoutMs: checkedTimeout("timeoutMs", timeoutMs), ...backup,
  }
}

export function parseModel(name: string): ModelRef {
  const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(name) ?? []
  if (!providerID || !id) throw new Error(`expected a model as "provider/model", got "${name}"`)
  return variant ? { providerID, id, variant } : { providerID, id }
}
