// Read bounded snapshots from the worker's existing loopback OpenCode API.
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { state, type Binding } from "./records.ts"

const run = promisify(execFile)
const pageSizes = [64, 16, 4, 2, 1]
const historyPages = 3
const responseLimit = 4 * 1024 * 1024
const probeAfter = 60_000
class OversizedResponse extends Error {}
export class WorkerResponse extends Error {
  readonly status: number
  constructor(status: number) {
    super(`Worker OpenCode returned ${status}`)
    this.status = status
  }
}

export type Message = {
  id: string
  type: string
  text?: string
  time: { created: number }
  outcome?: string
  metadata?: { source?: unknown, shellID?: unknown, state?: unknown }
  content?: { type: string, text?: string, name?: string, id?: string,
    state?: { status?: string, content?: { type: string, text?: string }[] } }[]
}

export type Request = { id: string, sessionID: string }
export type PageHint = { size: number, retryAt: number }
type MessagePage = { data: Message[], cursor?: { next?: string | null } }

export async function connectWorker(thread: Binding, signal: AbortSignal) {
  const { stdout } = await run("podman", ["port", thread.container, "4096/tcp"], { signal, timeout: 3_000, maxBuffer: 1024 })
  const port = stdout.trim()
  if (!/^127\.0\.0\.1:[0-9]{1,5}$/.test(port)) throw new Error("Expected one loopback worker port")
  const password = (await readFile(join(state, thread.worker, "password"), "utf8")).trim()
  return workerSession(`http://${port}`, password, thread.session, "/workspace", signal)
}

export async function workerSession(endpoint: string, password: string, sessionID: string, directory: string, signal: AbortSignal) {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const origin = `${endpoint}/api/session`
  const session = `/${sessionID}`
  async function request<T>(path: string, readSignal: AbortSignal, body?: object): Promise<T> {
    const response = await fetch(origin + path, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { authorization, "Content-Type": "application/json" },
      signal: AbortSignal.any([readSignal, AbortSignal.timeout(5_000)]), redirect: "error",
    })
    if (!response.ok || !response.body) throw new WorkerResponse(response.status)
    const chunks: Uint8Array[] = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > responseLimit) throw new OversizedResponse("Worker response exceeded the report limit")
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  }
  const get = <T>(suffix = "", readSignal = signal) => request<T>(session + suffix, readSignal)
  const { data } = await get<{ data: {
    id: string, parentID?: string, title?: string, revert?: unknown, outcome?: string,
    model?: { providerID: string, id: string, variant?: string },
    location: { directory: string }, time: { created: number, archived?: number, idle?: number }
  } }>()
  if (data.id !== sessionID || data.location.directory !== directory) throw new Error("Worker session binding changed")
  return {
    data, get,
    active: () => request<{ data: Record<string, unknown> }>("/active", signal),
    prompt: (body: object) => request<{ data: { id: string, sessionID: string } }>(`${session}/prompt`, signal, body),
  }
}

export async function readWorker(thread: Binding, signal: AbortSignal, hint: PageHint | undefined, after: number) {
  const { data, get } = await connectWorker(thread, signal)
  async function messagePage(sizes: number[], type?: "user" | "idle") {
    for (const size of sizes) {
      try {
        const { data, cursor } = await get<MessagePage>(`/message?order=desc&limit=${size}${type ? `&type=${type}` : ""}`)
        return { messages: data, next: cursor?.next, size }
      } catch (error) {
        if (!(error instanceof OversizedResponse)) throw error
      }
    }
  }
  const now = Date.now()
  const remembered = hint && hint.retryAt > now && pageSizes.includes(hint.size) ? hint : undefined
  const [page, { data: requests }] = await Promise.all([
    messagePage(remembered ? pageSizes.filter(size => size <= remembered.size) : pageSizes).catch(() => undefined),
    get<{ data: Request[] }>("/permission").catch(() => ({ data: undefined })),
  ])
  // A single oversized message can hide even the newest idle marker during a tool call.
  const history = page ?? await messagePage([1], "idle").catch(() => undefined)
  const messages = history?.messages ?? []
  let next = page?.next
  for (let i = 1; page && next && i < historyPages && (messages.at(-1)?.time.created ?? 0) > after; i++) {
    try {
      const earlier = await get<MessagePage>(`/message?limit=${page.size}&cursor=${encodeURIComponent(next)}`)
      messages.push(...earlier.data)
      next = earlier.cursor?.next
    } catch {
      // Keep the readable newer page (and permission observations) on a failed continuation.
      break
    }
  }
  signal.throwIfAborted()
  const size = page?.size ?? 1
  const pageHint = size === pageSizes[0] ? undefined :
    (remembered?.size === size ? remembered : { size, retryAt: now + probeAfter })
  let markers: Promise<{ data: Message[] }> | undefined
  const idleMarkers = () => markers ??= get<{ data: Message[] }>("/message?type=idle&order=desc&limit=32")
  return {
    created: data.time.created, title: typeof data.title === "string" ? data.title : undefined, messages, hasOlder: !page || !!next, pageHint,
    history: { next, mixed: !!page, limit: size },
    readMessages: (query: URLSearchParams, readSignal: AbortSignal) => get<MessagePage>(`/message?${query}`, readSignal),
    requests: Array.isArray(requests) ? requests.filter(request => request?.sessionID === thread.session) : undefined,
    async gapAfter(after: number, before: number) {
      const result = await idleMarkers().catch(() => undefined)
      return result?.data.some(message => message.time.created > after && message.time.created < before)
    },
    async previousUser(before: number) {
      // A long turn can push its opening prompt out of the mixed message page.
      const [users, { data: markers }] = await Promise.all([
        messagePage([16, 4, 2, 1], "user").catch(() => undefined),
        idleMarkers().catch(() => ({ data: undefined })),
      ])
      if (!markers) return
      const boundary = markers.find(message => message.time.created < before)?.time.created
      if (boundary === undefined && markers.length === 32) return
      return users?.messages.find(message => message.time.created > (boundary ?? 0) && message.time.created < before)
    },
  }
}
