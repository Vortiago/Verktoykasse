// The plugin's options, from the `options` object in opencode.jsonc.

export interface Options {
  /** `provider/model`, or `provider/model#variant` to set the reasoning effort. */
  model: string
  /** Ask the same reviewer for a yes or no before a full review. */
  quickPass: boolean
  /** Overrides only the effort of the quick pass. */
  quickVariant?: string
  /** Judges a call that `model` refuses to judge. Null for none. */
  fallbackModel: string | null
  /** `log` records verdicts and changes nothing. `enforce` applies them. */
  mode: "log" | "enforce"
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

export const DEFAULT_MODEL = "anthropic/claude-sonnet-5-6#low"
// Sonnet 5 answers the calls that the newer Claude models refuse.
const DEFAULT_FALLBACK_MODEL = "anthropic/claude-sonnet-5#low"
const DEFAULT_TIMEOUT_MS = 60_000

export function resolveOptions(input: Readonly<Record<string, unknown>>): Options {
  const {
    model = DEFAULT_MODEL,
    quickPass = false,
    quickVariant,
    fallbackModel = DEFAULT_FALLBACK_MODEL,
    mode = "log",
    attended = true,
    classifyAllShell = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = input
  if (typeof model !== "string") throw new Error(`expected model as text, got ${JSON.stringify(model)}`)
  parseModel(model)
  if (input.quickModel != null) throw new Error("Remove quickModel. Set quickPass: true to screen calls with the configured model.")
  if (typeof quickPass !== "boolean") {
    throw new Error(`expected quickPass as true or false, got ${JSON.stringify(quickPass)}`)
  }
  if (quickVariant !== undefined && (typeof quickVariant !== "string" || !/^[\w.-]+$/.test(quickVariant))) {
    throw new Error(`expected quickVariant as a variant name, got ${JSON.stringify(quickVariant)}`)
  }
  if (fallbackModel !== null) {
    if (typeof fallbackModel !== "string") {
      throw new Error(`expected fallbackModel as text or null, got ${JSON.stringify(fallbackModel)}`)
    }
    parseModel(fallbackModel)
  }
  if (mode !== "log" && mode !== "enforce") {
    throw new Error(`expected mode "log" or "enforce", got ${JSON.stringify(mode)}`)
  }
  if (typeof attended !== "boolean") {
    throw new Error(`expected attended as true or false, got ${JSON.stringify(attended)}`)
  }
  if (typeof classifyAllShell !== "boolean") {
    throw new Error(`expected classifyAllShell as true or false, got ${JSON.stringify(classifyAllShell)}`)
  }
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) {
    throw new Error(`expected timeoutMs above 0, got ${JSON.stringify(timeoutMs)}`)
  }
  return { model, quickPass, quickVariant, fallbackModel, mode, attended, classifyAllShell, timeoutMs }
}

export function parseModel(name: string): ModelRef {
  const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(name) ?? []
  if (!providerID || !id) throw new Error(`expected a model as "provider/model", got "${name}"`)
  return variant ? { providerID, id, variant } : { providerID, id }
}
