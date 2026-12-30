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

async function relay(host, state, worker, model) {
  const record = join(state, "ocbox", worker)
  const directory = join(record, "relay")
  await mkdir(directory, { recursive: true })
  await writeFile(join(record, "route.json"), JSON.stringify({ model }))
  const config = { plugins: [join(source, "proxy")] }
  if (model.startsWith("openai/")) config.providers = { openai: { settings: { encoding: "none", transport: "http" } } }
  await writeFile(join(directory, "opencode.json"), JSON.stringify(config))
  const location = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const status = await until("relay activation", async () => {
    const api = await host(`plugin?${location}`)
    const plugin = api?.find(item => item.id === "ocfleet-worker-proxy")
    return ["failed", "active"].includes(plugin?.state.status) && plugin.state.status
  })
  if (status !== "active") assert.fail(await readFile(join(record, "relay.error"), "utf8"))
  const inventory = await host(`model?${location}`)
  if (model.startsWith(`${providerID}/`)) assert.equal(inventory.find(item => item.providerID === providerID && item.id === id)?.package, packageName)
  const selected = spawnSync("jq", ["-ce", "--arg", "ref", model, "-f", join(source, "host-model.jq")],
    { input: JSON.stringify({ data: inventory }), encoding: "utf8" })
  return { record, selected }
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
  const settings = { apiKey: account, baseURL: `http://127.0.0.1:${upstream.address().port}/private`, transport: "http", encoding: "none" }
  const models = { [id]: { modelID: wireID, name: "Offline model", capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 400000, output: 65536 }, variants: [{ id: variant, settings: { reasoningEffort: variant } }] } }
  const host = await privateServer(t, join(folder, "host"), {
    providers: {
      [providerID]: { package: packageName, settings, models },
      "fixture-incompatible": { package: "@opencode/ai/providers/anthropic-compatible", settings, models },
    },
  }, state)
  await mkdir(join(state, "ocbox"), { recursive: true })
  for (const [name, model] of [
    ["ocbox-00000003", `${providerID}/${id}#unapproved`],
    ["ocbox-00000004", `fixture-incompatible/${id}#${variant}`],
  ]) {
    const wrong = await relay(host, state, name, model)
    assert.notEqual(wrong.selected.status, 0, "launcher preflight rejects an unavailable effort or protocol")
    const wrongRelay = JSON.parse(await readFile(join(wrong.record, "relay.json"), "utf8"))
    const wrongReply = await fetch(`http://127.0.0.1:${wrongRelay.port}/v1/chat/completions`, {
      method: "POST", headers: { Authorization: `Bearer ${wrongRelay.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: id, messages: [{ role: "user", content: "Unapproved marker" }] }),
    })
    assert.equal(wrongReply.status, 503)
    await wrongReply.text()
  }
  assert.equal(seen.length, 0)

  async function worker(number) {
    const hostRelay = await relay(host, state, `ocbox-0000000${number}`, ref)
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

test("built-in OpenAI continues to use the host's Responses transport", { timeout: 30_000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), "ocfleet-responses-relay-"))
  const calls = []
  const upstream = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    calls.push({ body: JSON.parse(Buffer.concat(chunks)), path: request.url, authorization: request.headers.authorization })
    const text = "Offline Responses reply"
    const item = { type: "message", id: "msg_fixture", role: "assistant", content: [{ type: "output_text", text }] }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    for (const [type, value] of [
      ["response.output_item.added", { item: { ...item, content: [] } }],
      ["response.output_text.delta", { item_id: item.id, content_index: 0, delta: text }],
      ["response.output_item.done", { item }],
      ["response.completed", { response: { id: "fixture", output: [item] } }],
    ]) response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)
    response.end()
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(async () => {
    upstream.closeAllConnections()
    upstream.close()
    await rm(folder, { recursive: true, force: true })
  })
  const state = join(folder, "state")
  const host = await privateServer(t, join(folder, "host"), {
    providers: { openai: {
      settings: { apiKey: "offline-responses-token", baseURL: `http://127.0.0.1:${upstream.address().port}/private` },
      models: { fixture: { name: "Offline Responses fixture", capabilities: { tools: true },
        variants: [{ id: "medium", settings: { reasoningEffort: "medium" } }] } },
    } },
  }, state)
  const selected = await relay(host, state, "ocbox-00000001", "openai/fixture#medium")
  assert.equal(selected.selected.status, 0, selected.selected.stderr)
  const { port, token } = JSON.parse(await readFile(join(selected.record, "relay.json"), "utf8"))
  const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "fixture", input: [{ type: "message", role: "user", content: "Offline probe" }] }),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  assert.equal(response.status, 200, text)
  assert.match(text, /Offline Responses reply/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, "/private/responses")
  assert.equal(calls[0].authorization, "Bearer offline-responses-token")
  assert.equal(calls[0].body.model, "fixture")
  assert.equal(calls[0].body.reasoning.effort, "medium")
  assert.equal(calls[0].body.store, false)
})
