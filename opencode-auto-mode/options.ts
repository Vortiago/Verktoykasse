// The plugin's options, from the `options` object in opencode.jsonc.

export interface Options {
  /** `provider/model`, or `provider/model#variant` to set the reasoning effort. */
  model: string
  /** `log` records verdicts and changes nothing. `enforce` applies them. */
  mode: "log" | "enforce"
  /** False when nobody can answer a prompt. A call that would ask is then denied. */
  attended: boolean
  timeoutMs: number
}

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export const DEFAULT_MODEL = "anthropic/claude-haiku-5-5#low"
const DEFAULT_TIMEOUT_MS = 60_000

export function resolveOptions(input: Readonly<Record<string, unknown>>): Options {
  const { model = DEFAULT_MODEL, mode = "log", attended = true, timeoutMs = DEFAULT_TIMEOUT_MS } = input
  if (typeof model !== "string") throw new Error(`expected model as text, got ${JSON.stringify(model)}`)
  if (mode !== "log" && mode !== "enforce") {
    throw new Error(`expected mode "log" or "enforce", got ${JSON.stringify(mode)}`)
  }
  if (typeof attended !== "boolean") {
    throw new Error(`expected attended as true or false, got ${JSON.stringify(attended)}`)
  }
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) {
    throw new Error(`expected timeoutMs above 0, got ${JSON.stringify(timeoutMs)}`)
  }
  return { model, mode, attended, timeoutMs }
}

export function parseModel(name: string): ModelRef {
  const [, providerID, id, variant] = /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(name) ?? []
  if (!providerID || !id) throw new Error(`expected a model as "provider/model", got "${name}"`)
  return variant ? { providerID, id, variant } : { providerID, id }
}
