// One prompt to the sidecar's model, outside every session.
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Settings } from "./settings.js"

export function textGenerator({ experimental }: Pick<Context, "experimental">, { model, effort }: Settings) {
  return async (prompt: string, signal: AbortSignal) => {
    const result = await experimental.generate.text({ prompt, model: { ...model, variant: effort } }, { signal })
    return result.text
  }
}
