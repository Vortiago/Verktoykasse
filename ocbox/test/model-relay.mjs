// Real private OpenCode relay and worker sessions against a loopback Chat Completions provider.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const providerID = "fixture-provider"
const id = "team/fixture"
const variant = "high"
const ref = `${providerID}/${id}#${variant}`
const wireID = "fixture-wire"
const packageName = "@opencode/ai/providers/openai-compatible"
const source = fileURLToPath(new URL("../", import.meta.url))
const repo = dirname(source)

async function until(label, check) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(100)
  }
  assert.fail(`Timed out: ${label}`)
}

async function privateServer(t, home, config, state) {
  const directory = join(home, ".config", "opencode")
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "opencode.json"), JSON.stringify(config))
  const password = "private-fixture-api"
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, XDG_STATE_HOME: state, OPENCODE_PASSWORD: password },
    stdio: ["ignore", "pipe", "inherit"],
  })
  t.after(async () => { if (child.kill()) await once(child, "close") })
  const output = createInterface({ input: child.stdout })
  const [line] = await once(output, "line", { signal: AbortSignal.timeout(15_000) })
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(url)
  return async (path, body) => {
    const response = await fetch(`${url}/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(12_000),
    })
    if (response.status === 503 && path.startsWith("plugin?")) return
    assert.ok(response.ok, `${path}: ${response.status} ${!response.ok ? await response.text() : ""}`)
    return (await response.json()).data
  }
}

async function sidecars(t, folder) {
  const modules = join(folder, "node_modules")
  await mkdir(modules)
  await symlink(join(source, "node_modules", "@opencode"), join(modules, "@opencode"))
  const names = ["tasklist-sidecar"]
  try {
    const entry = createRequire(import.meta.url).resolve("marked", { paths: [join(repo, "summary-sidecar"), "/opt/ocbox"] })
    await symlink(dirname(dirname(entry)), join(modules, "marked"))
    names.push("summary-sidecar")
  } catch {
    t.diagnostic("Summary sidecar fixture requires the existing marked dependency; testing task list and native relay.")
  }
  return Promise.all(names.map(async name => {
    const path = join(folder, name)
    await cp(join(repo, name), path, { recursive: true, filter: file => !file.endsWith("/node_modules") })
    return { package: path, options: { model: `${providerID}/${id}`, effort: variant } }
  }))
}

test("custom restricted relays preserve native effort, tools and account across concurrent workers", { timeout: 90_000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), "ocfleet-model-relay-"))
  const account = "private-fixture-provider-token"
  const seen = []
  let active = 0
  let peak = 0
  const upstream = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    const transcript = JSON.stringify(body.messages)
    const kind = transcript.includes("You keep the task list") ? "tasklist" :
      transcript.includes("Write an elevator pitch") ? "summary" : "thread"
    const ownsRead = body.tools?.some(tool => tool.function?.name === "read")
    seen.push({ body, kind, authorization: request.headers.authorization, path: request.url })
    if (request.url !== "/private/chat/completions" || request.headers.authorization !== `Bearer ${account}` ||
        body.model !== wireID || body.reasoning_effort !== variant) {
      response.writeHead(400).end("Incorrect fixture model, variant or route")
      return
    }
    active++
    peak = Math.max(peak, active)
    await delay(120)
    active--
    const tool = ownsRead && transcript.includes("Read the fixture note") &&
      !body.messages.some(message => message.role === "tool") && !transcript.includes("Follow-up marker")
    const content = kind === "tasklist" ? '{"changes":[],"waiting":"nobody"}' :
      kind === "summary" ? '{"headline":"Review fixture progress","pitch":"**Working on the fixture.**"}' : "Fixture completed"
    const delta = tool ? { role: "assistant", tool_calls: [{
      index: 0, id: "call_fixture", type: "function", function: { name: "read", arguments: '{"path":"note.txt"}' },
    }] } : { role: "assistant", content }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    for (const [part, finish_reason] of [[delta, null], [{}, tool ? "tool_calls" : "stop"]]) {
      const frame = { id: "fixture", object: "chat.completion.chunk", created: 1, model: wireID,
        choices: [{ index: 0, delta: part, finish_reason }] }
      response.write(`data: ${JSON.stringify(frame)}\n\n`)
    }
    response.end("data: [DONE]\n\n")
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(async () => {
    upstream.closeAllConnections()
    upstream.close()
    await rm(folder, { recursive: true, force: true })
  })

  const plugins = await sidecars(t, folder)
  const state = join(folder, "host-state")
  const host = await privateServer(t, join(folder, "host"), {
    providers: { [providerID]: { package: packageName,
      settings: { apiKey: account, baseURL: `http://127.0.0.1:${upstream.address().port}/private`, transport: "http", encoding: "none" },
      models: { [id]: { modelID: wireID, name: "Offline model", capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 400000, output: 65536 }, variants: [{ id: variant, settings: { reasoningEffort: variant } }] } },
    } },
  }, state)
  await mkdir(join(state, "ocbox"), { recursive: true })
  async function relay(worker, model) {
    const record = join(state, "ocbox", worker)
    const directory = join(record, "relay")
    await mkdir(directory, { recursive: true })
    await writeFile(join(record, "route.json"), JSON.stringify({ model }))
    await writeFile(join(directory, "opencode.json"), JSON.stringify({ plugins: [join(source, "proxy")] }))
    const endpoint = `plugin?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
    const status = await until("relay activation", async () => {
      const api = await host(endpoint)
      const plugin = api?.find(item => item.id === "ocfleet-worker-proxy")
      return ["failed", "active"].includes(plugin?.state.status) && plugin.state.status
    })
    const inventory = await host(`model?location%5Bdirectory%5D=${encodeURIComponent(directory)}`)
    const selected = spawnSync("jq", ["-ce", "--arg", "ref", model, "-f", join(source, "host-model.jq")],
      { input: JSON.stringify({ data: inventory }), encoding: "utf8" })
    return { status, record, selected }
  }
  const wrong = await relay("ocbox-00000003", `${providerID}/${id}#unapproved`)
  assert.notEqual(wrong.selected.status, 0, "launcher preflight rejects an unavailable effort")
  const wrongRelay = JSON.parse(await readFile(join(wrong.record, "relay.json"), "utf8"))
  const wrongReply = await fetch(`http://127.0.0.1:${wrongRelay.port}/v1/chat/completions`, {
    method: "POST", headers: { Authorization: `Bearer ${wrongRelay.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: id, messages: [{ role: "user", content: "Unapproved marker" }] }),
  })
  assert.equal(wrongReply.status, 503)
  await wrongReply.text()
  assert.equal(seen.length, 0)

  async function worker(number) {
    const hostRelay = await relay(`ocbox-0000000${number}`, ref)
    if (hostRelay.status !== "active") assert.fail(await readFile(join(hostRelay.record, "relay.error"), "utf8"))
    assert.equal(hostRelay.selected.status, 0, hostRelay.selected.stderr)
    const ready = join(hostRelay.record, "relay.json")
    const workerModel = join(hostRelay.record, "worker-model.json")
    await writeFile(workerModel, hostRelay.selected.stdout)
    const config = JSON.parse(execFileSync("jq", ["-es", "-f", join(source, "worker-model.jq"),
      join(hostRelay.record, "route.json"), ready, workerModel], { encoding: "utf8" }))
    assert.equal(config.model, ref)
    const local = config.providers[providerID]
    assert.deepEqual(local.models[id].limit, { context: 400000, output: 65536 })
    assert.deepEqual(local.models[id].variants, [{ id: variant }])
    assert.ok(!JSON.stringify(config).includes(account) && !JSON.stringify(config).includes(wireID))
    const home = join(folder, `worker-${number}`)
    const api = await privateServer(t, home, { ...config, plugins }, join(home, "state"))
    await writeFile(join(home, "note.txt"), `NOTE_MARKER_${number}`)
    const session = await api("session", { location: { directory: home },
      model: { providerID, id, variant }, permissions: [{ action: "read", resource: "*", effect: "allow" }] })
    assert.deepEqual(session.model, { providerID, id, variant })
    const relayURL = local.settings.baseURL
    const headers = { Authorization: `Bearer ${local.settings.apiKey}`, "Content-Type": "application/json" }
    for (const [path, override, status] of [
      ["/chat/completions", { model: "different" }, 400],
      ["/chat/completions", { reasoning_effort: "different" }, 400],
      ["/responses", {}, 404],
    ]) {
      const response = await fetch(relayURL + path, { method: "POST", headers,
        body: JSON.stringify({ model: id, messages: [{ role: "user", content: "BAD_MARKER" }], ...override }) })
      assert.equal(response.status, status)
      await response.text()
    }
    async function prompt(text) {
      await api(`session/${session.id}/prompt`, { text })
      return until("worker turn", async () => {
        const messages = await api(`session/${session.id}/message?order=desc&limit=32`)
        const user = messages.findIndex(message => message.type === "user" && message.text === text)
        if (messages[0]?.type !== "idle" || user < 0) return
        assert.equal(messages[0].outcome, "succeeded", JSON.stringify(messages.slice(0, 4)))
        return messages.slice(0, user)
      })
    }
    return { prompt }
  }
  const workers = await Promise.all([worker(1), worker(2)])
  assert.equal(seen.length, 0, "the relay must reject mismatches without calling the provider")
  const initial = await Promise.all(workers.map((worker, i) => worker.prompt(`Read the fixture note. THREAD_MARKER_${i + 1}`)))
  for (const messages of initial) {
    assert.ok(messages.flatMap(message => message.content ?? []).some(part => part.type === "tool" &&
      part.name === "read" && part.state.status === "completed"), JSON.stringify(messages))
  }
  await Promise.all(workers.map(worker => worker.prompt("Follow-up marker: continue.")))
  for (const { package: path } of plugins) {
    const name = path.includes("summary") ? "summary" : "tasklist"
    for (const tag of ["THREAD_MARKER_1", "THREAD_MARKER_2"]) {
      await until(`${name} generation for ${tag}`, () =>
        seen.some(call => call.kind === name && JSON.stringify(call.body.messages).includes(tag)))
    }
  }
  assert.ok(seen.some(call => JSON.stringify(call.body.messages).includes("NOTE_MARKER_1")))
  assert.ok(seen.some(call => JSON.stringify(call.body.messages).includes("NOTE_MARKER_2")))
  assert.ok(seen.some(call => JSON.stringify(call.body.messages).includes("Follow-up marker")))
  assert.ok(seen.every(call => !/THREAD_MARKER_1.*THREAD_MARKER_2|THREAD_MARKER_2.*THREAD_MARKER_1/.test(JSON.stringify(call.body.messages))))
  assert.ok(peak >= 2, "separate worker relays should call the host concurrently")
  assert.ok(seen.every(call => call.body.reasoning_effort === variant && call.body.model === wireID &&
    call.path === "/private/chat/completions" && call.authorization === `Bearer ${account}`))
})
