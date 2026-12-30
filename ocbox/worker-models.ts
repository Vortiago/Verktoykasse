import type { Plugin } from "@opencode/plugin"
import { isWorkerModel } from "./model-ref.ts"

export type InferencePath = "/chat/completions" | "/responses"
type ModelInfo = Awaited<ReturnType<Plugin.Context["model"]["list"]>>["data"][number]
type ProviderInfo = Awaited<ReturnType<Plugin.Context["provider"]["get"]>>["data"]

// SDK adapter entry points, independent of the configured provider ID.
export function inferencePath(adapter: string | undefined): InferencePath | undefined {
  if (adapter === "@opencode/ai/providers/openai-compatible") return "/chat/completions"
  // The unsuffixed OpenAI adapter defaults to Responses, including older relay records.
  if (adapter === "@opencode/ai/providers/openai/responses" || adapter === "@opencode/ai/providers/openai") return "/responses"
}

export function workerInferencePath(model: ModelInfo, variant: ModelInfo["variants"][number], provider?: ProviderInfo) {
  const path = inferencePath(model.package ?? provider?.package)
  // The private relay forces HTTP without compression for Responses providers.
  if (path === "/responses") return path
  const transport = variant.settings?.transport ?? model.settings?.transport ?? provider?.settings?.transport ?? "http"
  const encoding = variant.settings?.encoding ?? model.settings?.encoding ?? provider?.settings?.encoding ?? "none"
  if (transport === "http" && encoding === "none") return path
}

export async function findWorkerModels(ctx: Plugin.Context, query: string) {
  const [{ data: models }, { data: providers }] = await Promise.all([ctx.model.list(), ctx.provider.list()])
  const byProvider = new Map(providers.map(provider => [provider.id, provider]))
  const term = query.toLowerCase()
  const matches = models.filter(model => model.enabled && model.capabilities.tools).flatMap(model =>
    model.variants.flatMap(variant => {
      const ref = `${model.providerID}/${model.id}#${variant.id}`
      if (!isWorkerModel(ref) || !(model.name.toLowerCase().includes(term) || ref.toLowerCase().includes(term)) ||
          !workerInferencePath(model, variant, byProvider.get(model.providerID))) return []
      return [{ name: model.name, ref }]
    })
  ).sort((a, b) => a.ref.localeCompare(b.ref))
  return { models: matches.slice(0, 30), ...(matches.length > 30 ? { more: true } : {}) }
}
