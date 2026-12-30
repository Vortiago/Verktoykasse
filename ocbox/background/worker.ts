// Read bounded snapshots from the worker's existing loopback OpenCode API.
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { state, type Binding } from "./records.ts"

const run = promisify(execFile)
const pageSizes = [64, 16, 4, 2, 1]
const responseLimit = 4 * 1024 * 1024
const probeAfter = 60_000
class OversizedResponse extends Error {}

export type Message = {
  id: string
  type: string
  time: { created: number }
  outcome?: string
  metadata?: { source?: unknown }
  content?: { type: string, text?: string }[]
}

export type Request = { id: string, sessionID: string }
export type PageHint = { size: number, retryAt: number }
type MessagePage = { data: Message[], cursor?: { next?: string | null } }

export async function readWorker(thread: Binding, signal: AbortSignal, hint?: PageHint) {
  const { stdout } = await run("podman", ["port", thread.container, "4096/tcp"], { signal, timeout: 3_000, maxBuffer: 1024 })
  const port = stdout.trim()
  if (!/^127\.0\.0\.1:[0-9]{1,5}$/.test(port)) throw new Error("Expected one loopback worker port")
  const password = (await readFile(join(state, thread.worker, "password"), "utf8")).trim()
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const session = `http://${port}/api/session/${thread.session}`
  async function get<T>(suffix = ""): Promise<T> {
    const response = await fetch(session + suffix, {
      headers: { authorization }, signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), redirect: "error",
    })
    if (!response.ok || !response.body) throw new Error(`Worker OpenCode returned ${response.status}`)
    const chunks: Uint8Array[] = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > responseLimit) throw new OversizedResponse("Worker response exceeded the report limit")
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  }
  async function messagePage(sizes: number[], type?: "user" | "idle") {
    for (const size of sizes) {
      try {
        const { data, cursor } = await get<MessagePage>(`/message?order=desc&limit=${size}${type ? `&type=${type}` : ""}`)
        return { messages: data, hasOlder: !!cursor?.next, size }
      } catch (error) {
        if (!(error instanceof OversizedResponse)) throw error
      }
    }
  }
  const { data } = await get<{ data: { id: string, location: { directory: string }, time: { created: number } } }>()
  if (data.id !== thread.session || data.location.directory !== "/workspace") throw new Error("Worker session binding changed")
  const now = Date.now()
  const remembered = hint && hint.retryAt > now && pageSizes.includes(hint.size) ? hint : undefined
  const [page, { data: requests }] = await Promise.all([
    messagePage(remembered ? pageSizes.filter(size => size <= remembered.size) : pageSizes),
    get<{ data: Request[] }>("/permission"),
  ])
  // A single oversized message can hide even the newest idle marker during a tool call.
  const history = page ?? await messagePage([1], "idle")
  const size = page?.size ?? 1
  const pageHint = size === pageSizes[0] ? undefined :
    (remembered?.size === size ? remembered : { size, retryAt: now + probeAfter })
  let markers: Promise<{ data: Message[] }> | undefined
  const idleMarkers = () => markers ??= get<{ data: Message[] }>("/message?type=idle&order=desc&limit=32")
  return {
    created: data.time.created, messages: history?.messages ?? [], hasOlder: !page || page.hasOlder, pageHint,
    requests: requests.filter(request => request.sessionID === thread.session),
    async gapAfter(after: number, before: number) {
      const { data } = await idleMarkers()
      return data.some(message => message.time.created > after && message.time.created < before)
    },
    async previousUser(before: number) {
      // A long turn can push its opening prompt out of the mixed message page.
      const [users, { data: markers }] = await Promise.all([
        messagePage([16, 4, 2, 1], "user"),
        idleMarkers(),
      ])
      const boundary = markers.find(message => message.time.created < before)?.time.created ?? 0
      return users?.messages.find(message => message.time.created > boundary && message.time.created < before)
    },
  }
}
