// The worker supplies the conversation. The host chooses the model, endpoint and account.
import type { Model, Plugin } from "@opencode/plugin"
import type { IncomingMessage, ServerResponse } from "node:http"
import { once } from "node:events"

type Selection = { id: string, variant: string }
const maxInputBytes = 16 * 1024 * 1024

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function localTools(tools: unknown): boolean {
  return Array.isArray(tools) && tools.every(tool => object(tool) &&
    (tool.type === "function" || tool.type === "custom" || (tool.type === "namespace" && localTools(tool.tools))))
}

function localItem(item: unknown): boolean {
  if (!object(item)) return false
  if (item.type === "additional_tools") return localTools(item.tools)
  if (item.type === "message" || (!item.type && item.role)) {
    return typeof item.content === "string" || (Array.isArray(item.content) && item.content.every(localItem))
  }
  if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
    return typeof item.output === "string" || (Array.isArray(item.output) && item.output.every(localItem))
  }
  if (item.type === "input_image") return typeof item.image_url === "string" && item.image_url.startsWith("data:image/") && !item.file_id
  return ["input_text", "output_text", "reasoning", "function_call", "custom_tool_call", "compaction"].includes(String(item.type))
}

export function modelRequest(model: Selection, value: unknown) {
  if (!object(value) || value.model !== model.id || !Array.isArray(value.input) || !value.input.every(localItem)
    || !localTools(value.tools ?? []) || (object(value.reasoning) && value.reasoning.effort && value.reasoning.effort !== model.variant)) {
    throw new Error("Expected the approved model, effort and worker-local tools")
  }
  return {
    model: model.id,
    instructions: typeof value.instructions === "string" ? value.instructions : "",
    input: value.input,
    tools: value.tools ?? [],
    stream: true,
    store: false,
    reasoning: { effort: model.variant },
    include: ["reasoning.encrypted_content"],
  }
}

async function readInput(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxInputBytes) throw new Error("Worker request too large")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown
}

// OpenCode's transient generation returns text only. Its HTTP hooks preserve streamed tool calls
// for the worker without running any tool on the host or forwarding provider headers.
export async function infer(ctx: Plugin.Context, model: Model.Ref & Selection, request: IncomingMessage, response: ServerResponse) {
  let body: string
  try {
    body = JSON.stringify(modelRequest(model, await readInput(request)))
  } catch {
    response.writeHead(400).end("Expected a supported worker request for the approved model and effort")
    return
  }
  if (response.destroyed) return
  const cancelled = new AbortController()
  response.once("close", () => {
    if (!response.writableFinished) cancelled.abort()
  })
  const { id: sessionID } = await ctx.session.create({
    title: "ocfleet inference", model, permissions: [{ action: "*", resource: "*", effect: "deny" }],
  })
  const scope = { providerID: model.providerID }
  const hooks: Array<{ dispose(): Promise<void> }> = []
  try {
    hooks.push(await ctx.session.hook("http.request", event => {
      if (event.sessionID !== sessionID) return
      if (event.kind !== "generate" || event.model.id !== model.id || event.model.variant !== model.variant) {
        throw new Error("Unexpected model selection for worker inference")
      }
      event.request = new Request(event.request, { body })
    }, scope))
    hooks.push(await ctx.session.hook("http.response", async event => {
      if (event.sessionID !== sessionID || event.kind !== "generate") return
      if (!event.response.ok || !event.response.body) {
        response.writeHead(event.response.status).end("Host model request failed")
        return
      }
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" })
      const reader = event.response.clone().body!.getReader()
      try {
        while (!response.destroyed) {
          const { value, done } = await reader.read()
          if (done) break
          if (!response.write(value)) await once(response, "drain", { signal: cancelled.signal })
        }
        response.end()
      } finally {
        reader.releaseLock()
      }
    }, scope))
    hooks.push(await ctx.session.hook("retry", event => {
      if (event.sessionID === sessionID) event.decision = { retry: false }
    }))
    await ctx.session.generate({ sessionID, prompt: "Handle the attached ocfleet request." }, { signal: cancelled.signal })
    if (!response.headersSent) throw new Error("Host does not support streamed worker inference")
  } finally {
    await Promise.allSettled(hooks.map(hook => hook.dispose()))
    await ctx.session.remove({ sessionID })
  }
}
