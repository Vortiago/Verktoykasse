// The plugin's options, from the `options` object in opencode.jsonc.

export interface Options {
  /** `provider/model`, or `provider/model#variant` to set the reasoning effort. */
  model: string
  /** Only a clearly safe call can finish at this optional first pass. */
  quickModel: string | null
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
    quickModel = null,
    fallbackModel = DEFAULT_FALLBACK_MODEL,
    mode = "log",
    attended = true,
    classifyAllShell = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = input
  if (typeof model !== "string") throw new Error(`expected model as text, got ${JSON.stringify(model)}`)
  parseModel(model)
  checkOptionalModel("quickModel", quickModel)
  checkOptionalModel("fallbackModel", fallbackModel)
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
  return { model, quickModel, fallbackModel, mode, attended, classifyAllShell, timeoutMs }
}

function checkOptionalModel(option: string, value: unknown): asserts value is string | null {
  if (value === null) return
  if (typeof value !== "string") throw new Error(`expected ${option} as text or null, got ${JSON.stringify(value)}`)
  parseModel(value)
}

export function parseModel(name: string): ModelRef {
  const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(name) ?? []
  if (!providerID || !id) throw new Error(`expected a model as "provider/model", got "${name}"`)
  return variant ? { providerID, id, variant } : { providerID, id }
}
