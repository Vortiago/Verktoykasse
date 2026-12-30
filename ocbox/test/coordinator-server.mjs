// A private OpenCode service exercises the installed tool policy against a loopback model.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

async function provider(t) {
  const requests = []
  const calls = []
  function queueCall(name, input) {
    const id = `call_${requests.length}`
    calls.push({ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } })
    return id
  }
  const server = createServer(async (req, res) => {
    let text = ""
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    requests.push(body)
    const reply = { id: "test", created: 1, model: "local" }
    const message = { role: "assistant", content: "Received" }
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ...reply, object: "chat.completion", choices: [{ index: 0, message, finish_reason: "stop" }] }))
      return
    }
    const action = calls.shift()
    const delta = action ? { role: "assistant", tool_calls: [action] } : message
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    for (const [part, finish_reason] of [[delta, null], [{}, action ? "tool_calls" : "stop"]]) {
      const frame = { ...reply, object: "chat.completion.chunk", choices: [{ index: 0, delta: part, finish_reason }] }
      res.write(`data: ${JSON.stringify(frame)}\n\n`)
    }
    res.end("data: [DONE]\n\n")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  return { requests, queueCall, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

async function service(t, baseURL) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ocfleet-agent-")))
  let child
  t.after(async () => {
    if (child?.kill()) await once(child, "close")
    await rm(home, { recursive: true, force: true })
  })
  await configure(home, baseURL)
  const password = randomBytes(24).toString("hex")
  child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, OPENCODE_PASSWORD: password },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const output = createInterface({ input: child.stdout })
  const [line] = await once(output, "line", { signal: AbortSignal.timeout(15_000) })
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(url, "expected OpenCode to report a loopback URL")
  async function api(path, body) {
    const response = await fetch(`${url}/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 503 && path === "info") return
    assert.ok(response.ok, `${path} returned ${response.status}`)
    if (response.status !== 204) return response.json()
  }
  return { api, home }
}

async function eventually(label, read) {
  const end = Date.now() + 15_000
  while (Date.now() < end) {
    const value = await read()
    if (value) return value
    await delay(100)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

async function configure(home, baseURL) {
  const folder = join(home, ".config", "opencode")
  await mkdir(folder, { recursive: true })
  const plugin = fileURLToPath(new URL("../", import.meta.url))
  const config = {
    plugins: [plugin], model: "fixture/local",
    providers: { fixture: {
      name: "Fixture", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL, apiKey: "fixture" }, models: { local: { name: "Local" } },
    } },
  }
  await writeFile(join(folder, "opencode.json"), JSON.stringify(config))
}

test("a private session switches agents, restricts tools and protects automatic turns", { timeout: 90_000 }, async t => {
  const { requests, queueCall, baseURL } = await provider(t)
  const { api, home } = await service(t, baseURL)
  await eventually("OpenCode startup", () => api("info"))
  const location = { directory: home }
  const agents = await eventually("the ocfleet primary agent", async () => {
    const { data } = await api(`agent?location%5Bdirectory%5D=${encodeURIComponent(home)}`)
    return data.some(agent => agent.id === "coordinator") && data
  })
  assert.equal(agents[0].id, "build")
  const coordinator = agents.find(agent => agent.id === "coordinator")
  assert.equal(coordinator.mode, "primary")
  assert.equal(coordinator.hidden, false)
  const { data } = await api("session", { location, title: "Agent policy", agent: "coordinator" })
  const session = `session/${data.id}`
  async function permission(action, resource = "*") {
    return (await api(`${session}/permission`, { action, resources: [resource] })).data.effect
  }
  for (const action of ["read", "glob", "grep", "external_directory", "edit", "shell", "execute", "subagent", "webfetch", "unrelated_plugin"]) {
    assert.equal(await permission(action), "deny", action)
  }
  assert.equal(await permission("list_threads"), "allow")
  assert.equal(await permission("spawn_thread", "Demo:openai/example#low:ask"), "allow")

  async function turn(kind, text) {
    const start = requests.length
    await api(`${session}/${kind}`, { text })
    const request = await eventually(text, async () => {
      const { data } = await api(`${session}/message?order=desc&limit=1`)
      if (data[0]?.type !== "idle") return
      assert.ok(!data[0].error, `turn failed: ${data[0].error?.type}`)
      return requests.slice(start).find(item => JSON.stringify(item.messages).includes(text))
    })
    return (request.tools ?? []).map(tool => tool.function.name).sort()
  }
  async function callTool(name, input) {
    const start = requests.length
    const id = queueCall(name, input)
    await turn("prompt", `CALL_${name}_${start}`)
    const output = requests.slice(start).flatMap(request => request.messages).find(message => message.tool_call_id === id)
    assert.ok(output, `expected ${name} to return a tool message`)
    return output.content
  }
  assert.deepEqual(await turn("prompt", "FIRST_COORDINATOR_TURN"), [
    "coordinator_plan", "list_threads", "question", "send_thread", "set_thread_resolution",
    "spawn_thread", "thread_messages", "thread_result", "thread_review",
  ])
  assert.match(JSON.stringify(requests[0].messages), /You are the Coordinator/)
  assert.match(await callTool("list_threads", {}), /"threads":\[\]/)
  assert.match(await callTool("coordinator_plan", { text: "Verify the assignment" }), /"saved":true/)
  assert.match(await callTool("coordinator_plan", {}), /Verify the assignment/)
  const sample = join(home, "sample.txt")
  await writeFile(sample, "HOST_FILE_MARKER")
  await callTool("read", { path: sample })
  assert.ok(!JSON.stringify(requests).includes("HOST_FILE_MARKER"))

  const launch = { project: "Demo", model: "openai/example#low", requestID: "demo", task: "Test the project", allowWork: true }
  queueCall("spawn_thread", launch)
  await api(`${session}/prompt`, { text: "REQUEST_WORK" })
  const pending = await eventually("approval for sandbox work", async () => {
    const { data } = await api(`${session}/permission`)
    return data.find(request => request.action === "spawn_thread")
  })
  assert.deepEqual(pending.resources, ["Demo:openai/example#low:work"])
  await api(`${session}/permission/${pending.id}/reply`, { decision: "reject" })
  await eventually("the rejected launch to finish", async () => (await api(`${session}/message?order=desc&limit=1`)).data[0]?.type === "idle")
  await api(`${session}/agent`, { agent: "build" })
  assert.deepEqual(await turn("synthetic", "AUTOMATIC_UPDATE"), [])
  const build = await turn("prompt", "HUMAN_REQUEST")
  assert.ok(build.includes("shell") && !build.includes("coordinator_plan"))
  await api(`${session}/agent`, { agent: "coordinator" })
  assert.match(await callTool("coordinator_plan", {}), /Verify the assignment/)
})
