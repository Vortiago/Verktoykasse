// canonical source: sidecar-core/generate.ts@854d48e sha256:65b206be5b203b61151f2cbbbfe708aa842b16f43186596bffc4d4ee711b3fdd - @generated vendored copy, do not edit here
// One prompt to the sidecar's model, outside every session.
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Settings } from "./settings.js"

export function textGenerator({ experimental }: Pick<Context, "experimental">, { model, effort }: Settings) {
  return async (prompt: string, signal: AbortSignal) => {
    const result = await experimental.generate.text({ prompt, model: { ...model, variant: effort } }, { signal })
    return result.text
  }
}
