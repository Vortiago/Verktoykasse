import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { state, type Binding } from "./records.ts"

const run = promisify(execFile)

export type Message = {
  id: string
  type: string
  time: { created: number }
  outcome?: string
  metadata?: { source?: unknown }
  content?: { type: string, text?: string }[]
}

export type Request = { id: string, sessionID: string }

export async function readWorker(thread: Binding, signal: AbortSignal) {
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
      if (bytes > 4 * 1024 * 1024) throw new Error("Worker response exceeded the report limit")
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  }
  const { data } = await get<{ data: { id: string, location: { directory: string }, time: { created: number } } }>()
  if (data.id !== thread.session || data.location.directory !== "/workspace") throw new Error("Worker session binding changed")
  const [{ data: messages }, { data: requests }] = await Promise.all([
    get<{ data: Message[] }>("/message?order=desc&limit=64"),
    get<{ data: Request[] }>("/permission"),
  ])
  return {
    created: data.time.created, messages, requests: requests.filter(request => request.sessionID === thread.session),
    async previousUser(before: number) {
      // A long turn can push its opening prompt out of the mixed message page.
      const [{ data: users }, { data: markers }] = await Promise.all([
        get<{ data: Message[] }>("/message?type=user&order=desc&limit=16"),
        get<{ data: Message[] }>("/message?type=idle&order=desc&limit=32"),
      ])
      const boundary = markers.find(message => message.time.created < before)?.time.created ?? 0
      return users.find(message => message.time.created > boundary && message.time.created < before)
    },
  }
}
