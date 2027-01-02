// An isolated OpenCode server with a local OpenAI-compatible provider. Every call goes to the test.
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const SERVER_TIMEOUT_MS = 30_000
// Limit status and registration reads to ten per second while the server catches up.
const CHECK_INTERVAL_MS = 100
export const WORKTREE = "repos/tools/feature"

export interface Request {
  model: string
  messages: unknown[]
  tools?: { function: { name: string } }[]
  reasoning_effort?: string
  stream?: boolean
}

export type Reply = (input: Request) => Promise<object>
type Configure = (plugin: string) => object

function respond(response: ServerResponse, request: Request, answer: object) {
  const base = { id: "mock", created: 1, model: request.model }
  const finish_reason = "tool_calls" in answer ? "tool_calls" : "stop"
  const message = { role: "assistant", ...answer }
  if (!request.stream) {
    response.writeHead(200, { "Content-Type": "application/json" })
    response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }] }))
    return
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" })
  const send = (delta: object, finish: string | null) => {
    const choices = [{ index: 0, delta, finish_reason: finish }]
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices })}\n\n`)
  }
  if ("tool_calls" in message && Array.isArray(message.tool_calls)) message.tool_calls[0].index = 0
  send(message, null)
  send({}, finish_reason)
  response.end("data: [DONE]\n\n")
}

async function provider(t: TestContext, reply: Reply, failure: (error: unknown) => void) {
  const server = createServer(async (request, response) => {
    try {
      let body = ""
      for await (const chunk of request) body += chunk
      const input: Request = JSON.parse(body)
      respond(response, input, await reply(input))
    } catch (error) {
      response.writeHead(500).end()
      failure(error)
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  return `http://127.0.0.1:${address.port}/v1`
}

function packageAt(home: string) {
  const plugin = join(home, "package")
  const { files } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  for (const path of globSync(["package.json", ...files], { cwd: ROOT })) {
    cpSync(join(ROOT, path), join(plugin, path))
  }
  return plugin
}

function fixture(home: string, baseURL: string, configure: Configure) {
  const env = {
    HOME: home, PATH: process.env.PATH, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"), XDG_STATE_HOME: join(home, ".local/state"),
  }
  const repo = join(home, WORKTREE)
  mkdirSync(join(repo, "src"), { recursive: true })
  execFileSync("git", ["init", "-q"], { cwd: repo, env })
  writeFileSync(join(repo, "src/banner.js"), "show(activeDelay)\n")
  writeFileSync(join(repo, "src/denied.js"), "restrictedExample()\n")
  writeFileSync(join(repo, "src/blocked.js"), "policyExample()\n")
  execFileSync(join(ROOT, "../install.sh"), ["--target", "opencode", "clean-code", "simplified-technical-english"], { env })
  mkdirSync(join(home, ".claude"))
  symlinkSync(join(home, ".config/opencode/rules"), join(home, ".claude/rules"))
  const model = {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 100_000, output: 8_000 }, variants: [{ id: "low", body: { reasoning_effort: "low" } }],
  }
  const config = {
    model: "fixture/build", update: "disable", snapshots: false,
    instructions: ["~/.claude/rules/clean-code-rules.md", "~/.claude/rules/ste-rules.md"],
    permissions: [{ action: "read", resource: "*denied.js", effect: "ask" }],
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "fixture", effect: "allow" },
      { action: "tool.use", resource: "read:*blocked.js", effect: "deny" },
    ],
    providers: { fixture: {
      name: "Test", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL, apiKey: "test" }, models: { build: model, review: model },
    } },
    ...configure(packageAt(home)),
  }
  writeFileSync(join(home, ".config/opencode/opencode.jsonc"), JSON.stringify(config))
  return env
}

function parseStartup(text: string) {
  const url = text.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)\s/)
  const password = text.match(/server password (\S+)\s/)
  if (!url || !password) return
  const authorization = `Basic ${Buffer.from(`opencode:${password[1]}`).toString("base64")}`
  return { url: url[1], authorization }
}

function serve(t: TestContext, home: string, env: NodeJS.ProcessEnv) {
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: home, env })
  const listening = Promise.withResolvers<{ url: string, authorization: string }>()
  let startup = ""
  child.on("error", listening.reject)
  child.on("exit", code => listening.reject(new Error(`OpenCode exited before listening: ${code}`)))
  function addressFrom(chunk: Buffer) {
    startup += chunk
    const address = parseStartup(startup)
    if (!address) return
    child.stdout.off("data", addressFrom)
    child.stderr.off("data", addressFrom)
    startup = ""
    listening.resolve(address)
  }
  child.stdout.on("data", addressFrom)
  child.stderr.on("data", addressFrom)
  t.after(async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const exit = once(child, "exit")
    child.kill()
    await exit
  })
  return listening.promise
}

export async function isolated<T>(
  t: TestContext,
  configure: Configure,
  reply: Reply,
  start: (home: string, env: NodeJS.ProcessEnv) => Promise<T>,
) {
  const home = mkdtempSync(join(tmpdir(), "opencode-review-"))
  const signal = AbortSignal.timeout(SERVER_TIMEOUT_MS)
  const failure = Promise.withResolvers<never>()
  signal.addEventListener("abort", () => failure.reject(signal.reason))
  const until = <T>(promise: Promise<T>) => Promise.race([promise, failure.promise])
  const started = async () => {
    const baseURL = await provider(t, reply, failure.reject)
    const env = fixture(home, baseURL, configure)
    return until(start(home, env))
  }
  const host = await started().finally(() => {
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  })
  return { host, home, signal, until }
}

export async function openCode(t: TestContext, configure: Configure, reply: Reply, selection = {}) {
  const { host, home, signal, until } = await isolated(t, configure, reply, (home, env) => serve(t, home, env))
  const { url, authorization } = host
  async function api(path: string, input?: object) {
    const response = await fetch(url + "/api/" + path, {
      signal, method: input ? "POST" : "GET", headers: { authorization, "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
    const text = await response.text()
    assert.ok(response.ok, `${path}: ${response.status} ${text.slice(0, 500)}`)
    const body = text && JSON.parse(text)
    return path.startsWith("rpc/") ? body.output : body.data
  }
  const session = await api("session", { title: "Review test", agent: "build", ...selection })
  const path = `session/${session.id}`
  const request = await api(`${path}/prompt`, { text: "Add the time helper." })
  const idle = () => until(api(`experimental/${path}/wait`, {}))
  await idle()
  const status = () => api(`rpc/clean-code-review/status?location[directory]=${encodeURIComponent(home)}`, {
    input: { sessionID: session.id, includeHistory: true },
  })
  async function settledReview() {
    let result = await status()
    while (["idle", "pending", "running"].includes(result.state)) {
      await delay(CHECK_INTERVAL_MS, undefined, { signal })
      result = await status()
    }
    return result
  }
  async function activePlugins(): Promise<string[]> {
    const plugins = await api(`plugin?location[directory]=${encodeURIComponent(home)}`)
    const active = plugins.filter((item: { state: { status: string } }) => item.state.status === "active")
    return active.map((item: { id: string }) => item.id)
  }
  async function reload() {
    // OpenCode 2.6.7 acknowledges the reload before the replacement plugin registers its RPC.
    await api("location/reload", {})
    while (!(await activePlugins()).includes("clean-code-review")) await delay(CHECK_INTERVAL_MS, undefined, { signal })
  }
  const ids = await activePlugins()
  assert.ok(ids.includes("clean-code-review"), `expected clean-code-review, got ${ids.join(", ")}`)
  return { api, home, path, ids, request, until, idle, reload, status, settledReview }
}
