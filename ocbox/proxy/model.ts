// The worker supplies the conversation. Host OpenCode controls the endpoint and account.
import type { Model, Plugin } from "@opencode/plugin"
import type { IncomingMessage, ServerResponse } from "node:http"
import { once } from "node:events"
import type { InferencePath } from "../worker-models.ts"

type Selection = { id: string, variant: string }
export type InferenceModel = Model.Ref & Selection & { wireID: string }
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
    instructions: typeof value.instructions === "string" ? value.instructions : "",
    input: value.input,
    tools: value.tools ?? [],
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
  }
}

function badChat(): never { throw new Error("Expected local Chat Completions messages and function tools") }

function chatContent(content: unknown) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return badChat()
  return content.map(part => {
    if (object(part) && part.type === "text" && typeof part.text === "string") return { type: "text", text: part.text }
    if (object(part) && part.type === "image_url" && object(part.image_url) &&
        typeof part.image_url.url === "string" && /^data:image\/[A-Za-z0-9.+-]+;base64,/.test(part.image_url.url)) {
      return { type: "image_url", image_url: { url: part.image_url.url } }
    }
    return badChat()
  })
}

function chatMessage(message: unknown) {
  if (!object(message)) return badChat()
  const { role, content } = message
  if (role === "tool") {
    if (typeof message.tool_call_id !== "string" || typeof content !== "string") return badChat()
    return { role, content, tool_call_id: message.tool_call_id }
  }
  if (role === "assistant") {
    const tool_calls = message.tool_calls
    if (tool_calls !== undefined && !Array.isArray(tool_calls)) return badChat()
    const calls = tool_calls?.map(call => {
      if (!object(call) || call.type !== "function" || typeof call.id !== "string" || !object(call.function) ||
          typeof call.function.name !== "string" || typeof call.function.arguments !== "string") return badChat()
      return { id: call.id, type: "function", function: { name: call.function.name, arguments: call.function.arguments } }
    })
    const reasoning = Object.fromEntries(["reasoning_content", "reasoning", "reasoning_text", "reasoning_opaque"]
      .flatMap(field => typeof message[field] === "string" ? [[field, message[field]]] : []))
    return { role, content: content == null ? null : chatContent(content), tool_calls: calls, ...reasoning }
  }
  if (role === "system" || role === "developer" || role === "user") return { role, content: chatContent(content) }
  return badChat()
}

export function chatConversation(model: Selection, value: unknown) {
  if (!object(value) || value.model !== model.id || !Array.isArray(value.messages) ||
      (value.reasoning_effort !== undefined && value.reasoning_effort !== model.variant)) return badChat()
  const definitions = value.tools ?? []
  if (!Array.isArray(definitions)) return badChat()
  const tools = definitions.map(tool => {
    if (!object(tool) || tool.type !== "function" || !object(tool.function)) return badChat()
    const { name, description, parameters, strict } = tool.function
    if (typeof name !== "string" || (parameters !== undefined && !object(parameters))) return badChat()
    return { type: "function", function: { name, parameters,
      description: typeof description === "string" ? description : undefined,
      strict: typeof strict === "boolean" ? strict : undefined } }
  })
  const choice = value.tool_choice
  let tool_choice
  if (choice === "auto" || choice === "none" || choice === "required") tool_choice = choice
  else if (choice !== undefined) {
    if (!object(choice) || choice.type !== "function" || !object(choice.function)) return badChat()
    const name = choice.function.name
    if (!tools.some(tool => tool.function.name === name)) return badChat()
    tool_choice = { type: "function", function: { name } }
  }
  return { messages: value.messages.map(chatMessage), tools: value.tools === undefined ? undefined : tools, tool_choice }
}

function hostChatBody(host: Record<string, unknown>, conversation: ReturnType<typeof chatConversation>) {
  if (!Array.isArray(host.messages)) throw new Error("Expected the host's Chat Completions request")
  // Keep the native adapter's variant parameters, including provider-specific effort.
  const body: Record<string, unknown> = { ...host, ...conversation }
  // The relay is stateless and only supplies worker-local function tools.
  for (const field of ["functions", "function_call", "web_search_options", "plugins", "previous_response_id", "conversation"]) delete body[field]
  if ("store" in body) body.store = false
  return body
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
export async function infer(ctx: Plugin.Context, model: InferenceModel, path: InferencePath,
  request: IncomingMessage, response: ServerResponse) {
  const { wireID, ...ref } = model
  const chat = path === "/chat/completions"
  let conversation: ReturnType<typeof chatConversation> | undefined
  let responses: ReturnType<typeof modelRequest> | undefined
  try {
    const value = await readInput(request)
    if (chat) conversation = chatConversation(model, value)
    else responses = modelRequest(model, value)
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
    title: "ocfleet inference", model: ref, permissions: [{ action: "*", resource: "*", effect: "deny" }],
  })
  const scope = { providerID: model.providerID }
  const hooks: Array<{ dispose(): Promise<void> }> = []
  try {
    hooks.push(await ctx.session.hook("experimental.ws.handshake", event => {
      if (event.sessionID === sessionID) throw new Error("Worker inference requires HTTP")
    }, scope))
    hooks.push(await ctx.session.hook("http.request", async event => {
      if (event.sessionID !== sessionID) return
      if (event.kind !== "generate" || event.model.providerID !== model.providerID ||
          event.model.id !== model.id || event.model.variant !== model.variant) {
        throw new Error("Unexpected model selection for worker inference")
      }
      const encoding = event.request.headers.get("content-encoding")
      if (event.request.method !== "POST" || !new URL(event.request.url).pathname.endsWith(path) ||
          (encoding && encoding !== "identity")) {
        throw new Error("The selected model uses an unsupported HTTP inference protocol")
      }
      const native: unknown = await event.request.clone().json()
      if (!object(native) || native.model !== wireID || native.stream !== true) {
        throw new Error("Expected the host's selected streamed model")
      }
      const body = JSON.stringify(conversation
        ? hostChatBody(native, conversation)
        : { ...responses, model: wireID, reasoning: native.reasoning })
      const headers = new Headers(event.request.headers)
      headers.delete("content-length")
      event.request = new Request(event.request, { headers, body })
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
