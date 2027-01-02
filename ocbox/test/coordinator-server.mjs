// A private OpenCode service exercises the installed tool policy against a loopback model.
import assert from "node:assert/strict"
import { execFile, execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { reportBody } from "../background/reconcile.ts"
import { parseWorkers, resolutionAction } from "../sidebar.ts"
import { coordinatorAdmissions, exchangeRows } from "../questions/exchange.ts"

async function provider(t) {
  const requests = []
  const calls = []
  const replies = []
  let callCount = 0
  function queueCall(name, input) {
    const id = `call_${callCount++}`
    calls.push({ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } })
    return id
  }
  function hold() {
    const gate = Promise.withResolvers()
    replies.push({ gate: gate.promise })
    return gate.resolve
  }
  const server = createServer(async (req, res) => {
    let text = ""
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    requests.push(body)
    const reply = { id: "test", created: 1, model: "local" }
    const next = body.stream ? replies.shift() : undefined
    if (next?.gate) await next.gate
    if (next?.fail) {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "Fixture failure" } }))
      return
    }
    const message = { role: "assistant", content: next?.text ?? "Received" }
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
  return {
    requests, queueCall, hold, reply: text => replies.push({ text }), fail: () => replies.push({ fail: true }),
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
  }
}

async function service(t, baseURL, { install = true, env = {}, extensions = [] } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ocfleet-agent-")))
  let child
  t.after(async () => {
    if (child?.kill()) await once(child, "close")
    await rm(home, { recursive: true, force: true })
  })
  await configure(home, baseURL, install, extensions)
  const password = randomBytes(24).toString("hex")
  child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, OPENCODE_PASSWORD: password, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const output = createInterface({ input: child.stdout })
  const [line] = await once(output, "line", { signal: AbortSignal.timeout(15_000) })
  const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(url, "expected OpenCode to report a loopback URL")
  async function api(path, body, method = body ? "POST" : "GET") {
    const response = await fetch(`${url}/api/${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 503 && path === "info") return
    if (!response.ok) assert.fail(`${path} returned ${response.status}: ${await response.text()}`)
    if (response.status !== 204) return response.json()
  }
  return { api, home, url, password }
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

async function configure(home, baseURL, install, extensions) {
  const folder = join(home, ".config", "opencode")
  await mkdir(folder, { recursive: true })
  const plugin = fileURLToPath(new URL("../", import.meta.url))
  const config = {
    plugins: [...(install ? [plugin] : []), ...extensions], model: "fixture/local",
    providers: { fixture: {
      name: "Fixture", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL, apiKey: "fixture" }, models: { local: { name: "Offline Small Model",
        capabilities: { tools: true }, variants: [{ id: "fixture-effort" }] } },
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
  assert.equal(await permission("spawn_thread", "Demo:openai/example#low:work"), "allow")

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
    "answer_question", "coordinator_plan", "list_threads", "question", "send_thread", "set_thread_resolution",
    "spawn_thread", "thread_messages", "thread_result", "thread_review",
  ])
  assert.ok(!(await turn("synthetic", "UNLABELLED_AUTOMATIC_UPDATE")).includes("spawn_thread"))
  assert.match(JSON.stringify(requests[0].messages), /You are the Coordinator/)
  assert.match(await callTool("list_threads", {}), /"threads":\[\]/)
  const choices = { models: [{ ref: "fixture/local#fixture-effort", name: "Offline Small Model" }] }
  for (const modelQuery of ["fixture/local", "small model"]) {
    assert.deepEqual(JSON.parse(await callTool("list_threads", { modelQuery })), choices)
  }
  assert.match(await callTool("coordinator_plan", { text: "Verify the assignment" }), /"saved":true/)
  assert.match(await callTool("coordinator_plan", {}), /Verify the assignment/)
  const sample = join(home, "sample.txt")
  await writeFile(sample, "HOST_FILE_MARKER")
  await callTool("read", { path: sample })
  assert.ok(!JSON.stringify(requests).includes("HOST_FILE_MARKER"))

  await api(session, { permissions: [{ action: "spawn_thread", resource: "*:work", effect: "ask" }] }, "PATCH")
  const launch = { project: "Demo", model: "fixture-provider/team/fixture#high", requestID: "demo", task: "Test the project" }
  queueCall("spawn_thread", launch)
  await api(`${session}/prompt`, { text: "REQUEST_WORK" })
  const pending = await eventually("approval for sandbox work", async () => {
    const { data } = await api(`${session}/permission`)
    return data.find(request => request.action === "spawn_thread")
  })
  assert.deepEqual(pending.resources, ["Demo:fixture-provider/team/fixture#high:work"])
  await api(`${session}/permission/${pending.id}/reply`, { decision: "reject" })
  await eventually("the rejected launch to finish", async () => (await api(`${session}/message?order=desc&limit=1`)).data[0]?.type === "idle")
  await api(`${session}/agent`, { agent: "build" })
  const beforeReport = requests.length
  await api(`${session}/synthetic`, { text: "RACING_THREAD_REPORT", metadata: { source: "ocfleet.thread-report" } })
  await eventually("the raced report to finish", async () => {
    const { data } = await api(`${session}/message?order=desc&limit=2`)
    return data[0]?.type === "idle" && data[1]?.text === "RACING_THREAD_REPORT"
  })
  assert.equal(requests.length, beforeReport, "a report must never invoke Build")
  assert.deepEqual(await turn("synthetic", "AUTOMATIC_UPDATE"), [])
  const build = await turn("prompt", "HUMAN_REQUEST")
  assert.ok(build.includes("shell") && !build.includes("coordinator_plan"))
  assert.ok(!build.includes("list_threads"))
  const models = await callTool("execute", { code: "return await tools.opencode.models()" })
  assert.match(models, /fixture.*local/)
  assert.ok(!JSON.stringify(requests).includes("RACING_THREAD_REPORT"))
  await api(`${session}/agent`, { agent: "coordinator" })
  assert.match(await callTool("coordinator_plan", {}), /Verify the assignment/)
})

test("two owned threads report and get an answer with no TUI", { timeout: 150_000 }, async t => {
  const folder = await mkdtemp(join(tmpdir(), "ocfleet-reports-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const state = join(folder, "ocbox")
  const bin = join(folder, "bin")
  await mkdir(state)
  await mkdir(bin)
  // Podman is the only worker operation replaced here. The launcher still sends the follow-up to OpenCode.
  await writeFile(join(bin, "podman"), `#!/bin/bash
set -eu
case "$1" in
  port) cat "$XDG_STATE_HOME/$2.port" ;;
  info) echo 'true false' ;;
  inspect) echo running ;;
  exec)
    if [[ $5 == git && $6 == symbolic-ref ]]; then
      echo 'ocfleet/current-fixture'
    else
      printf '{"id":"%s","idleSince":1,"outcome":"succeeded"}\\000{}\\000{}\\000' "$7"
    fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
  // The worker image has BusyBox flock (no -w). Poll the inherited lock descriptor.
  const flock = execFileSync("which", ["flock"], { encoding: "utf8" }).trim()
  await writeFile(join(bin, "flock"), `#!/bin/bash
if [[ $1 == -n && $2 == 8 && -e $XDG_STATE_HOME/observe-race ]]; then
  if "${flock}" "$@"; then exit 0; fi
  read -r -a parent <"/proc/$PPID/stat"
  echo "\${parent[3]}" >>"$XDG_STATE_HOME/race-contenders"
  exit 1
fi
if [[ $1 == -w ]]; then
  deadline=$((SECONDS + $2))
  shift 2
  until "${flock}" -n "$@"; do
    (( SECONDS < deadline )) || exit 1
    sleep 0.02
  done
  exit 0
fi
exec "${flock}" "$@"
`, { mode: 0o700 })
  const cli = execFileSync("which", ["opencode"], { encoding: "utf8" }).trim()
  await writeFile(join(bin, "opencode"), `#!/bin/bash
if [[ $1 == api ]]; then set -- --server "$(<"$XDG_STATE_HOME/host-url")" "$@"; fi
exec "${cli}" "$@"
`, { mode: 0o700 })
  const [hostModel, firstModel, secondModel] = await Promise.all([provider(t), provider(t), provider(t)])
  const env = { XDG_STATE_HOME: folder, PATH: `${bin}:${process.env.PATH}` }
  const extensions = [fileURLToPath(new URL("../questions/worker/", import.meta.url))]
  const [host, first, second] = await Promise.all([
    service(t, hostModel.baseURL, { env }),
    service(t, firstModel.baseURL, { install: false, extensions }),
    service(t, secondModel.baseURL, { install: false, extensions }),
  ])
  await writeFile(join(folder, "host-url"), host.url)
  const hostLocation = { directory: host.home }
  const locationQuery = `location%5Bdirectory%5D=${encodeURIComponent(host.home)}`
  await eventually("Coordinator plugin activation", async () => {
    const { data } = await host.api(`agent?${locationQuery}`)
    return data.some(agent => agent.id === "coordinator")
  })
  async function session(server, options) {
    return (await server.api("session", { title: "Fixture assignment", ...options })).data.id
  }
  async function messages(server, id, type = "") {
    return (await server.api(`session/${id}/message?order=desc&limit=64${type ? `&type=${type}` : ""}`)).data
  }
  async function idle(server, id, outcome = "succeeded") {
    return eventually(`${id} to be ${outcome}`, async () => {
      if ((await server.api(`session/${id}/inbox`)).data.length || (await server.api("session/active")).data[id]) return
      const [last] = await messages(server, id)
      return last?.type === "idle" && (outcome === null || last.outcome === outcome) && last
    })
  }
  const owner = await session(host, { location: hostLocation, agent: "coordinator" })
  const watcher = await session(host, { location: hostLocation, agent: "coordinator" })
  await host.api(`session/${owner}/prompt`, { text: "Review only the threads I own." })
  await idle(host, owner)
  await host.api(`session/${watcher}/prompt`, { text: "Watch another assignment." })
  await idle(host, watcher)

  async function record(server, worker, permissions = []) {
    const sessionID = await session(server, { location: { directory: "/workspace" },
      permissions: [...permissions, { action: "ask_question", resource: "*", effect: "allow" }] })
    const container = worker === "ocbox-00000011" ? "a".repeat(64) : "b".repeat(64)
    const path = join(state, worker)
    const portFile = join(folder, `${container}.port`)
    const connect = () => writeFile(portFile, new URL(server.url).host)
    await mkdir(path)
    await Promise.all([
      connect(),
      writeFile(join(path, "container"), container),
      writeFile(join(path, "password"), server.password),
      writeFile(join(path, "coordinator"), owner),
      writeFile(join(path, "metadata.json"), JSON.stringify({ worker, session: sessionID, model: "fixture/local", resolvedAt: null })),
    ])
    return { worker, session: sessionID, owner, connect, portFile, path }
  }
  const a = await record(first, "ocbox-00000011")
  const b = await record(second, "ocbox-00000012", [{ action: "read", resource: "*", effect: "ask" }])
  const launcher = fileURLToPath(new URL("../ocbox.sh", import.meta.url))
  const launcherEnv = { ...env, HOME: host.home, OPENCODE_SESSION_ID: owner }
  const command = (...args) => execFileSync("bash", [launcher, ...args], { env: launcherEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  const proxyCommand = async (...args) => (await promisify(execFile)("bash", [launcher, ...args], { env: launcherEnv })).stdout
  const displayed = (thread = b) => parseWorkers(command("monitor", owner)).find(worker => worker.worker === thread.worker)
  assert.throws(() => execFileSync("bash", [launcher, "monitor", owner], {
    env: { ...launcherEnv, OPENCODE_SESSION_ID: watcher }, stdio: "pipe",
  }), /coordinator session/)
  async function sync({ worker, session, owner }, query = locationQuery) {
    const result = await host.api(`rpc/ocfleet-reports/reconcile?${query}`, { input: { worker, session, owner } })
    return result.output.status
  }
  async function startReport(thread) {
    const status = await sync(thread)
    assert.ok(["delivered", "deferred"].includes(status), `Expected report admission, got ${status}`)
  }
  async function confirmReport(thread) {
    await eventually("the delivery cursor to catch up", async () => ["delivered", "current"].includes(await sync(thread)))
  }
  async function reportCount() {
    return (await messages(host, owner, "synthetic")).filter(message => message.metadata?.source === "ocfleet.thread-report").length
  }
  async function report(thread, pattern) {
    return eventually(String(pattern), async () => (await messages(host, owner, "synthetic")).find(message =>
      message.metadata?.worker === thread.worker && message.metadata?.session === thread.session && pattern.test(message.text)))
  }
  firstModel.reply("Old result stays out of the Coordinator")
  await first.api(`session/${a.session}/prompt`, { text: "Old task." })
  await idle(first, a.session)
  assert.equal(await sync(a), "disabled")
  await writeFile(join(state, "reports-since"), String(Date.now()))
  assert.equal(await sync(a), "current")
  assert.equal(await sync(b), "current")
  assert.equal(await reportCount(), 0)

  // Idle delivery, routed to the original coordinator. Its genuine tool execution answers that thread.
  firstModel.reply("QUESTION_MARKER: Should we keep the existing format?")
  await first.api(`session/${a.session}/prompt`, { text: "Check the format." })
  await idle(first, a.session)
  assert.equal(await sync({ ...a, owner: watcher }), "stale")
  assert.equal(await sync({ ...a, session: b.session }), "stale")
  assert.equal((await messages(host, watcher, "synthetic")).length, 0)
  assert.equal(await reportCount(), 0)
  const hostStart = hostModel.requests.length
  hostModel.queueCall("send_thread", { worker: a.worker, session: a.session, text: "ANSWER_MARKER: Keep the existing format." })
  hostModel.queueCall("send_thread", { worker: a.worker, session: a.session, text: "ANSWER_MARKER: Repeated answer." })
  firstModel.reply("Kept the existing format.")
  await startReport(a)
  const question = await report(a, /QUESTION_MARKER/)
  assert.match(question.text, /ocbox-00000011.*ocfleet\/00000011/)
  await idle(host, owner)
  const tool = (await messages(host, owner, "assistant")).flatMap(message => message.content)
    .find(part => part.type === "tool" && part.name === "send_thread")
  assert.ok(tool, JSON.stringify(hostModel.requests.slice(hostStart).map(request => request.tools?.map(tool => tool.function.name))))
  assert.equal(tool.state.status, "completed", JSON.stringify(tool.state))
  await eventually("Coordinator answer reaches its thread", async () =>
    (await messages(first, a.session, "user")).find(message => message.text.includes("ANSWER_MARKER")))
  await idle(first, a.session)
  const answers = (await messages(first, a.session, "user")).filter(message => message.text.includes("ANSWER_MARKER"))
  assert.deepEqual(answers.map(message => message.text), ["ANSWER_MARKER: Keep the existing format."])
  assert.deepEqual(hostModel.requests[hostStart].tools.map(tool => tool.function.name), ["send_thread"])
  // First reconcile confirms the question; the next carries the worker's new answer.
  await confirmReport(a)
  await sync(a)
  assert.equal((await report(a, /Kept the existing format/)).metadata.reply, false)
  await idle(host, owner)
  await confirmReport(a)
  assert.equal(await sync(a), "current")

  // Steer an in-flight turn, without queuing user input or starting a second model call while it is busy.
  const busyStart = hostModel.requests.length
  const release = hostModel.hold()
  await host.api(`session/${owner}/prompt`, { text: "BUSY_MARKER: Review my plan." })
  await eventually("Coordinator is in its model call", () => hostModel.requests.length > busyStart)
  secondModel.reply("DONE_MARKER: Checks passed and the branch is ready.")
  await second.api(`session/${b.session}/prompt`, { text: "Run the checks." })
  await idle(second, b.session)
  // Model a large tool log just behind the newest idle marker and final reply.
  const pageAttempts = []
  let unreadableActivity = false
  const limitedWorker = createServer(async (req, res) => {
    const url = new URL(req.url, second.url)
    if (unreadableActivity === "permission" && url.pathname.endsWith("/permission")) {
      res.end('{"data":[false]}')
      return
    }
    if (url.pathname.endsWith("/message") && !url.searchParams.has("type")) {
      const limit = Number(url.searchParams.get("limit"))
      pageAttempts.push(limit)
      if (unreadableActivity || limit >= 4) {
        res.end(Buffer.alloc(4 * 1024 * 1024 + 1, " "))
        return
      }
    }
    const upstream = await fetch(url, { headers: { authorization: req.headers.authorization } })
    res.writeHead(upstream.status)
    res.end(Buffer.from(await upstream.arrayBuffer()))
  })
  limitedWorker.listen(0, "127.0.0.1")
  t.after(() => limitedWorker.close())
  try {
    await once(limitedWorker, "listening")
    await writeFile(b.portFile, `127.0.0.1:${limitedWorker.address().port}`)
    assert.equal(await sync(b), "deferred")
    assert.equal(await sync(b), "deferred")
    assert.deepEqual(pageAttempts.slice(0, 4), [64, 16, 4, 2])
    assert.ok(pageAttempts.slice(4).length && pageAttempts.slice(4).every(size => size === 2))
    const { data } = await host.api(`session/${owner}/inbox`)
    assert.equal(data.length, 1)
    assert.equal(data[0].type, "synthetic")
    assert.equal(data[0].delivery, "steer")
    assert.equal(hostModel.requests.length, busyStart + 1)
  } finally {
    release()
    await b.connect()
  }
  assert.match((await report(b, /DONE_MARKER/)).text, /ocfleet\/00000012/)
  await idle(host, owner)
  await confirmReport(b)

  // Worker sidecars do not generate report turns.
  await second.api(`session/${b.session}/prompt`, { text: "Refresh the checklist.", metadata: { source: "tasklist-sidecar" } })
  await idle(second, b.session)
  assert.equal(await sync(b), "current")

  // A reply from an automatic review wake must not start a Coordinator report turn.
  const beforeReview = await reportCount()
  secondModel.reply("REVIEW_WAKE_REPLY")
  await second.api(`session/${b.session}/prompt`, {
    text: "Check the review evidence.", metadata: { source: "ocfleet.pr-review" },
  })
  await idle(second, b.session)
  assert.ok((await messages(second, b.session, "assistant")).some(message =>
    message.content?.some(part => part.type === "text" && part.text === "REVIEW_WAKE_REPLY")))
  assert.equal(await sync(b), "current")
  assert.equal(await reportCount(), beforeReview)

  // Real worker permission wait, with no approval from the relay.
  secondModel.queueCall("read", { path: "/workspace/CONTEXT.md" })
  await second.api(`session/${b.session}/prompt`, { text: "Read the context." })
  const waiting = await eventually("worker permission request", async () => (await second.api(`session/${b.session}/permission`)).data[0])
  const waitingWork = await second.api(`session/${b.session}/prompt`, { text: "Wait behind the permission.", delivery: "queue", resume: false })
  assert.deepEqual([displayed().activity, displayed().queued], ["permission", 1])
  await second.api(`session/${b.session}/inbox/${waitingWork.data.id}`, undefined, "DELETE")
  await startReport(b)
  const permission = await report(b, /waiting for permission/)
  assert.match(permission.text, new RegExp(waiting.id))
  assert.doesNotMatch(permission.text, /CONTEXT.md/)
  await confirmReport(b)
  assert.equal(await sync(b), "current")
  assert.equal((await second.api(`session/${b.session}/permission`)).data.length, 1)
  await second.api(`session/${b.session}/permission/${waiting.id}/reply`, { decision: "reject" })
  await idle(second, b.session, null)
  await idle(host, owner)
  await startReport(b)
  await report(b, /(?:failed|interrupted) turn/)
  await idle(host, owner)
  await confirmReport(b)

  // Defer while the selected agent is unrestricted, recover after an unavailable worker and a location eviction.
  await host.api(`session/${owner}/agent`, { agent: "plan" })
  firstModel.fail()
  await first.api(`session/${a.session}/prompt`, { text: "Run the failing fixture." })
  await idle(first, a.session, "failed")
  const beforeFailure = await reportCount()
  const beforeModel = hostModel.requests.length
  assert.equal(await sync(a), "deferred")
  assert.equal(await reportCount(), beforeFailure)
  assert.equal(hostModel.requests.length, beforeModel)
  const cursor = join(a.path, "reports.json")
  const uncertain = await readFile(cursor)
  await rm(a.portFile)
  assert.equal(await sync(a), "unavailable")
  await host.api(`session/${owner}/agent`, { agent: "coordinator" })
  await host.api(`debug/location?${locationQuery}`, undefined, "DELETE")
  await eventually("the evicted report plugin to reactivate", async () =>
    (await host.api(`plugin?${locationQuery}`)).data.some(plugin => plugin.id === "ocbox" && plugin.state.status === "active"))
  await a.connect()
  // A private server can strand a previously admitted steer in the inbox across a restart.
  const journal = JSON.parse(uncertain)
  const parked = reportBody(journal.thread, journal.queue[0])
  await host.api(`session/${owner}/synthetic`, { ...parked, resume: false })
  assert.ok((await host.api(`session/${owner}/inbox`)).data.some(item => item.id === parked.id))
  await startReport(a)
  await startReport(a)
  assert.equal((await report(a, /failed turn/)).metadata.reply, false)
  await idle(host, owner)
  await confirmReport(a)
  const afterFailure = hostModel.requests.length
  // An acknowledgement can be lost after native admission. The same event ID must survive replay.
  await writeFile(cursor, uncertain)
  assert.equal(await sync(a), "delivered")
  assert.equal(await sync(a), "current")
  assert.equal(await reportCount(), beforeFailure + 1)
  assert.equal(hostModel.requests.length, afterFailure)

  const releaseWorker = firstModel.hold()
  const busyWorker = firstModel.requests.length
  await first.api(`session/${a.session}/prompt`, { text: "Wait to be interrupted." })
  try {
    await eventually("worker started", () => firstModel.requests.length > busyWorker)
    await first.api(`session/${a.session}/interrupt?resume=false`, undefined, "POST")
  } finally {
    releaseWorker()
  }
  await idle(first, a.session, "interrupted")
  const runner = spawn("bash", [launcher, "reports"], {
    env: { ...env, HOME: host.home, OPENCODE_PASSWORD: host.password },
    stdio: ["ignore", "ignore", "inherit"],
  })
  const stopped = once(runner, "close")
  t.after(async () => {
    runner.kill()
    await stopped
  })
  await report(a, /interrupted turn/)
  await idle(host, owner)
  runner.kill()
  assert.deepEqual(await stopped, [0, null])

  // A busy human turn may get an answerable report for the same thread as two intentional sends.
  const mixedStart = hostModel.requests.length
  const releaseHuman = hostModel.hold()
  const mixedReport = reportBody(b, {
    kind: "turn", turn: { id: "msg_mixedFixture" }, outcome: "succeeded", text: "Can we revise the checklist?", reply: true,
  })
  const humanTexts = ["HUMAN_FOLLOWUP: Keep the first check.", "HUMAN_FOLLOWUP: Add a second check."]
  try {
    await host.api(`session/${owner}/prompt`, { text: "Send both of my checklist instructions to the thread." })
    await eventually("the human-directed Coordinator turn to start", () => hostModel.requests.length > mixedStart)
    await host.api(`session/${owner}/synthetic`, mixedReport)
    hostModel.queueCall("coordinator_plan", {}) // Finish the held model step before the report enters context.
    for (const text of humanTexts) hostModel.queueCall("send_thread", { worker: b.worker, session: b.session, text })
  } finally {
    releaseHuman()
  }
  await idle(host, owner)
  await idle(second, b.session)
  const timeline = await messages(host, owner)
  const reportAt = timeline.findIndex(message => message.id === mixedReport.id)
  assert.ok(reportAt >= 0)
  const sends = timeline.slice(0, reportAt).flatMap(message => message.content ?? [])
    .filter(part => part.name === "send_thread" && part.state.input.text.startsWith("HUMAN_FOLLOWUP:"))
  assert.equal(sends.length, 2)
  const followUps = (await messages(second, b.session, "user")).filter(message => message.text.startsWith("HUMAN_FOLLOWUP:"))
  assert.deepEqual(followUps.map(message => message.text).reverse(), humanTexts)
  assert.equal(new Set(followUps.map(message => message.id)).size, 2)
  assert.ok(followUps.every(message => message.metadata?.source === undefined))
  const admissions = coordinatorAdmissions(timeline, b).filter(item => item.kind === "Follow-up" && item.text.startsWith("HUMAN_FOLLOWUP:"))
  const exchange = exchangeRows(admissions, await messages(second, b.session), [])
  assert.deepEqual(exchange.filter(item => item.label === "Coordinator → Thread · Follow-up").map(item => item.text), humanTexts)
  assert.ok(exchange.some(item => item.label === "Thread → Coordinator · Reply"))
  assert.equal(coordinatorAdmissions(timeline, a).some(item => item.text.startsWith("HUMAN_FOLLOWUP:")), false)
  const saved = JSON.parse(await readFile(join(b.path, "exchange.json"), "utf8"))
  assert.equal(saved.binding.owner, owner)
  assert.equal(saved.binding.session, b.session)
  assert.equal(saved.binding.worker, b.worker)
  assert.deepEqual(saved.followUps.filter(item => item.text.startsWith("HUMAN_FOLLOWUP:")).map(item => item.promptID),
    followUps.map(item => item.id).reverse())

  // An idle sidecar can lag behind OpenCode's durable admission of a follow-up.
  assert.equal(resolutionAction(displayed()), "resolve")
  const previousReply = JSON.parse(command("result", b.worker, "--thread")).reply
  const queued = (await second.api(`session/${b.session}/prompt`, {
    text: "x".repeat(150_000), delivery: "queue", resume: false,
  })).data
  assert.throws(() => command("resolve", b.worker), /no queued messages/)
  assert.equal(resolutionAction(displayed()), undefined, "the Threads panel should agree with the launcher")
  assert.equal(displayed().activity, "queued")
  assert.equal(parseWorkers(command("list", "--threads")).find(worker => worker.worker === b.worker).queued, 1)
  assert.deepEqual(JSON.parse(command("result", b.worker, "--thread")).reply, previousReply)
  await rm(b.portFile)
  const unavailable = JSON.parse(command("result", b.worker, "--thread"))
  assert.equal(unavailable.activity, "unknown")
  assert.equal(unavailable.queued, null)
  assert.deepEqual(unavailable.reply, previousReply)
  assert.equal(resolutionAction(displayed()), undefined)
  await b.connect()
  assert.equal(displayed().activity, "queued")
  await second.api(`session/${b.session}/inbox/${queued.id}`, undefined, "DELETE")
  const synthetic = (await second.api(`session/${b.session}/synthetic`, { text: "A pending report.", resume: false })).data
  assert.equal(displayed().queued, 0)
  await second.api(`session/${b.session}/inbox/${synthetic.id}`, undefined, "DELETE")
  secondModel.reply("A newer final reply.")
  await second.api(`session/${b.session}/prompt`, { text: "Finish newer work." })
  await idle(second, b.session)
  unreadableActivity = "reply"
  await writeFile(b.portFile, `127.0.0.1:${limitedWorker.address().port}`)
  const staleReply = JSON.parse(await proxyCommand("result", b.worker, "--thread"))
  assert.equal(staleReply.activity, "idle")
  assert.equal(staleReply.replyStale, true)
  assert.deepEqual(staleReply.reply, previousReply)
  assert.equal((await proxyCommand("result", b.worker)).trim(), "null")
  unreadableActivity = "permission"
  const malformed = JSON.parse(await proxyCommand("result", b.worker, "--thread"))
  assert.equal(malformed.activity, "unknown")
  assert.equal(malformed.requests, null)
  assert.equal(parseWorkers(await proxyCommand("monitor", owner)).length, 2)
  await b.connect()
  assert.equal(JSON.parse(command("result", b.worker)).text, "A newer final reply.")

  const releaseActivity = secondModel.hold()
  const workerStart = secondModel.requests.length
  try {
    await second.api(`session/${b.session}/prompt`, { text: "Keep working." })
    await eventually("the worker to start", () => secondModel.requests.length > workerStart)
    for (const text of ["First queued job.", "Second queued job."]) {
      await second.api(`session/${b.session}/prompt`, { text, delivery: "queue", resume: false })
    }
    const working = displayed()
    assert.deepEqual([working.activity, working.queued], ["busy", 2])
    assert.equal(resolutionAction(working), undefined)
  } finally {
    releaseActivity()
  }
  const interrupted = displayed(a)
  assert.equal(interrupted.activity, "interrupted")
  assert.equal(resolutionAction(interrupted), "resolve")
  assert.ok(JSON.parse(command("resolve", a.worker)).resolvedAt)
  assert.equal(displayed(a).activity, "interrupted")
  command("send", a.worker, "Reopen this work.")
  await idle(first, a.session)

  for (const thread of [a, b]) {
    assert.equal(JSON.parse(await readFile(join(thread.path, "metadata.json"))).resolvedAt, null)
  }
  assert.equal((await messages(host, watcher, "synthetic")).length, 0)

  await eventually("all earlier reports to settle", async () => await sync(a) === "current")
  await idle(host, owner)
  const awayStart = hostModel.requests.length
  for (const [agent, text] of [["build", "HELD_FIRST"], ["plan", "HELD_SECOND"]]) {
    await host.api(`session/${owner}/agent`, { agent })
    firstModel.reply(text)
    await first.api(`session/${a.session}/prompt`, { text: `Check ${text}.` })
    await idle(first, a.session)
    assert.equal(await sync(a), "deferred")
  }
  firstModel.reply("MISSED_TURN")
  await first.api(`session/${a.session}/prompt`, { text: "An unobserved turn." })
  await idle(first, a.session)
  await Promise.all(Array.from({ length: 65 }, (_, index) =>
    first.api(`session/${a.session}/synthetic`, { text: `Fixture history ${index}`, resume: false })))
  firstModel.reply("HELD_NEWEST")
  await first.api(`session/${a.session}/prompt`, { text: "Finish the latest check." })
  await idle(first, a.session)
  assert.equal(await sync(a), "deferred")
  assert.equal(hostModel.requests.length, awayStart)
  await host.api(`session/${owner}/agent`, { agent: "coordinator" })
  await startReport(a)
  const batch = await report(a, /HELD_FIRST/)
  assert.match(batch.text, /HELD_FIRST[\s\S]*HELD_SECOND[\s\S]*MISSED_TURN[\s\S]*HELD_NEWEST/)
  await idle(host, owner)
  await confirmReport(a)
  assert.equal(await sync(a), "current")
  assert.equal(hostModel.requests.length, awayStart + 1)

  const oldTurn = (await messages(first, a.session, "idle"))[0]
  const oldQuestion = reportBody(a, {
    kind: "turn", turn: { id: oldTurn.id, at: oldTurn.time.created }, outcome: "succeeded", text: "Can I change the format?", reply: true,
  })
  const workerPrompts = (await messages(first, a.session, "user")).length
  command("resolve", a.worker)
  for (const resolved of [true, false]) {
    if (!resolved) command("reopen", a.worker)
    hostModel.queueCall("send_thread", { worker: a.worker, session: a.session, text: "An answer to an old question." })
    const { data } = await host.api(`session/${owner}/synthetic`, { ...oldQuestion, id: `msg_${randomBytes(32).toString("hex")}` })
    await eventually("the old report to be processed", async () => (await messages(host, owner, "synthetic")).some(message => message.id === data.id))
    await idle(host, owner)
    assert.equal((await messages(first, a.session, "user")).length, workerPrompts)
    assert.equal(!!JSON.parse(await readFile(join(a.path, "metadata.json"))).resolvedAt, resolved)
  }

  // Replace the recorded worker session after the report RPC has selected it.
  firstModel.reply("STALE_REPORT_MARKER")
  await first.api(`session/${a.session}/prompt`, { text: "Finish before the binding changes." })
  await idle(first, a.session)
  const replacement = await session(first, { location: { directory: "/workspace" } })
  const metadata = join(a.path, "metadata.json")
  const original = JSON.parse(await readFile(metadata))
  const changingWorker = createServer(async (req, res) => {
    const upstream = await fetch(new URL(req.url, first.url), { headers: { authorization: req.headers.authorization } })
    if (req.url.includes("/message?")) await writeFile(metadata, JSON.stringify({ ...original, session: replacement }))
    res.writeHead(upstream.status)
    res.end(Buffer.from(await upstream.arrayBuffer()))
  })
  changingWorker.listen(0, "127.0.0.1")
  t.after(() => changingWorker.close())
  await once(changingWorker, "listening")
  await writeFile(a.portFile, `127.0.0.1:${changingWorker.address().port}`)
  const beforeReplacement = await reportCount()
  assert.equal(await sync(a), "stale")
  assert.equal(await sync({ ...a, session: replacement }), "stale")
  assert.equal(await sync({ ...a, session: replacement, owner: watcher }), "stale")
  assert.equal(await reportCount(), beforeReplacement)
  assert.equal((await messages(host, watcher, "synthetic")).length, 0)

  // Seed a full, already observed turn queue; the new permission comes from the real worker API.
  await idle(second, b.session)
  const bJournal = join(b.path, "reports.json")
  const beforeSaturation = await readFile(bJournal)
  const saturated = JSON.parse(beforeSaturation)
  const bTurn = (await messages(second, b.session, "idle"))[0]
  saturated.turn = { id: bTurn.id, at: bTurn.time.created }
  const observed = Array.from({ length: 32 }, (_, index) => ({
    kind: "turn", turn: { id: `msg_observed${index}`, at: saturated.turn.at - 33 + index },
    outcome: "succeeded", text: `Observed report ${index}`, reply: false,
  }))
  saturated.queue = observed
  delete saturated.inFlight
  await writeFile(bJournal, JSON.stringify(saturated))
  await host.api(`session/${owner}/agent`, { agent: "plan" })
  await second.api(`session/${b.session}/prompt`, { text: "Finish work after the queue fills." })
  await idle(second, b.session)
  await second.api(`session/${b.session}/permission`, { action: "read", resources: ["/workspace/CONTEXT.md"] })
  const heldPermission = (await second.api(`session/${b.session}/permission`)).data[0]
  assert.ok(heldPermission)
  assert.equal(await sync(b), "deferred")
  await second.api(`session/${b.session}/permission/${heldPermission.id}/reply`, { decision: "reject" })
  assert.equal(await sync(b), "deferred")
  const held = JSON.parse(await readFile(bJournal))
  assert.deepEqual(held.queue.slice(0, 32), observed)
  assert.equal(held.turn.id, bTurn.id)
  assert.equal(held.queue.filter(item => item.kind === "overflow" && item.category === "turn").length, 1)
  assert.ok(held.queue.some(item => item.kind === "permission" && item.request === heldPermission.id))

  // The real worker tool records a question; only the host can accept an answer.
  await writeFile(metadata, JSON.stringify(original))
  await a.connect()
  await writeFile(bJournal, beforeSaturation)
  const hostView = fileURLToPath(new URL("../questions/host.ts", import.meta.url))
  const trustedUI = async (method, ...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      const [module, method, input] = process.argv.slice(1)
      const values = JSON.parse(input)
      const host = await import(module)
      if (method === "refreshWithThreadView") {
        const [owner, worker] = values
        const stop = host.trackThreadView(owner, worker)
        try { console.log(JSON.stringify(await host.refreshCoordinatorCards(owner, AbortSignal.timeout(8000)))) }
        finally { stop() }
      } else {
        if (method === "threadView" || method === "refreshCoordinatorCards") values.push(AbortSignal.timeout(8000))
        console.log(JSON.stringify(await host[method](...values) ?? null))
      }
    `, hostView, method, JSON.stringify(args)], { env: launcherEnv })
    return JSON.parse(stdout)
  }
  async function raise(server, model, thread, ...questions) {
    for (const question of questions) model.queueCall("ask_question", question)
    await server.api(`session/${thread.session}/prompt`, { text: "Work independently and ask about the choice." })
    await idle(server, thread.session)
  }
  async function ask(server, model, thread, ...questions) {
    await raise(server, model, thread, ...questions)
    return (await trustedUI("threadView", owner, thread)).cards
  }
  await host.api(`session/${owner}/agent`, { agent: "coordinator" })
  await host.api(`session/${owner}/prompt`, { text: "Use JSON for the export." })
  await idle(host, owner)
  await host.api(`session/${owner}/agent`, { agent: "plan" })
  const format = { text: "What format should the export use?", options: ["JSON", "CSV"] }
  const archive = { text: "What format should the archive use?", options: format.options }
  await raise(first, firstModel, a, format, archive)
  await raise(second, secondModel, b, format)
  for (let i = 0; i < 10; i++) {
    const worker = `ocbox-${String(i).padStart(8, "0")}`
    const directory = join(state, worker)
    await mkdir(directory)
    await Promise.all([
      writeFile(join(directory, "coordinator"), watcher),
      writeFile(join(directory, "container"), "c".repeat(64)),
      writeFile(join(directory, "metadata.json"), JSON.stringify({ worker, session: b.session })),
      writeFile(join(directory, "questions.json"), "not a question ledger"),
    ])
  }
  assert.deepEqual((await trustedUI("refreshWithThreadView", owner, a.worker)).cards.map(item => item.target.worker), [b.worker])
  const beforeDiscovery = hostModel.requests.length
  await rm(a.portFile)
  const discovered = await trustedUI("refreshCoordinatorCards", owner)
  const [bFormat] = discovered.cards.filter(item => item.target.worker === b.worker).map(item => item.card)
  assert.equal(discovered.cards.find(item => item.card.id === bFormat.id).title, "Fixture assignment")
  await a.connect()
  const aCards = (await trustedUI("refreshCoordinatorCards", owner)).cards
    .filter(item => item.target.worker === a.worker).map(item => item.card)
  const aFormat = aCards.find(card => card.text === format.text)
  const archiveFormat = aCards.find(card => card.text === archive.text)
  assert.equal(hostModel.requests.length, beforeDiscovery)
  assert.ok(aFormat && archiveFormat && bFormat && aFormat.id !== bFormat.id)
  assert.equal(displayed().needsAnswer, 1)
  await assert.rejects(trustedUI("userChoice", watcher, b, bFormat.id, "JSON"), /does not belong/)
  await second.api(`session/${b.session}/prompt`, { text: "JSON", metadata: { author: "user" } })
  await idle(second, b.session)
  assert.equal((await trustedUI("threadView", owner, b)).cards[0].state, "open")
  assert.equal(await sync(a), "deferred")

  const yesNo = ["Yes", "No"]
  const exportEvidence = `Use JSON for the export #${aFormat.id.slice(-8)}.`
  const archiveEvidence = "Use JSON for the archive."
  for (const text of [exportEvidence, archiveEvidence]) {
    await host.api(`session/${owner}/prompt`, { text })
    await idle(host, owner)
  }
  firstModel.queueCall("ask_question", { text: "Do you want headings too?", options: yesNo })
  for (const [question, evidence] of [[aFormat, "Use JSON for the export."], [aFormat, exportEvidence], [archiveFormat, archiveEvidence]]) {
    hostModel.queueCall("answer_question", {
      worker: a.worker, session: a.session, card: question.id, option: "JSON", evidence,
    })
  }
  await host.api(`session/${owner}/agent`, { agent: "coordinator" })
  await startReport(a)
  const questionReport = await report(a, new RegExp(aFormat.id))
  assert.ok(questionReport.text.indexOf("STALE_REPORT_MARKER") >= 0 &&
    questionReport.text.indexOf("STALE_REPORT_MARKER") < questionReport.text.indexOf(aFormat.id))
  await idle(host, owner)
  const reportedChoices = (await trustedUI("threadView", owner, a)).cards
  const answerTools = (await messages(host, owner, "assistant"))
    .flatMap(message => (message.content ?? []).filter(part => part.type === "tool" && part.name === "answer_question"))
    .map(part => ({ evidence: part.state.input?.evidence, state: part.state.status, error: part.state.error?.message }))
  assert.equal(reportedChoices.filter(card => card.answer?.author === "coordinator").length, 2, JSON.stringify(answerTools))
  await eventually("Coordinator answer and automatic follow-up", async () =>
    (await trustedUI("threadView", owner, a)).cards.length === 3)
  const sentCards = (await trustedUI("threadView", owner, a)).cards
  const aAnswer = sentCards.find(card => card.id === aFormat.id)
  const archivedAnswer = sentCards.find(card => card.id === archiveFormat.id)
  const automaticFollowUp = sentCards.find(card => card.text === "Do you want headings too?")
  assert.equal(aAnswer.answer.author, "coordinator")
  assert.equal(archivedAnswer.answer.author, "coordinator")
  assert.equal((await trustedUI("threadView", owner, a)).conversation
    .find(message => message.id === aAnswer.answer.promptID).role, "Coordinator")
  const audit = JSON.parse(await readFile(join(a.path, "questions.json"))).evidence[aAnswer.id]
  assert.equal(audit.text, exportEvidence)
  assert.equal(JSON.parse(await readFile(join(a.path, "questions.json"))).evidence[archivedAnswer.id].text, archiveEvidence)
  assert.ok(!(await messages(first, a.session, "user")).some(message => message.text.includes(exportEvidence)))
  assert.match(audit.messageID, /^msg_/)
  assert.equal(automaticFollowUp.needsUser, true)
  await idle(first, a.session)
  const losingDraft = "Use CSV for the archive and add a regression test."
  await assert.rejects(trustedUI("threadChat", owner, a, "automatic-winner", losingDraft, [aFormat.id, archiveFormat.id]),
    /JSON · Coordinator/)
  assert.ok(!(await messages(first, a.session, "user")).some(message => message.text === losingDraft))

  command("resolve", a.worker)
  await assert.rejects(trustedUI("userChoice", owner, a, automaticFollowUp.id, "Yes"), /resolved/)
  command("reopen", a.worker)
  await assert.rejects(trustedUI("userChoice", owner, a, automaticFollowUp.id, "Yes"), /no longer open/)
  assert.equal((await trustedUI("threadView", owner, a)).cards[2].state, "retired")

  await trustedUI("threadChat", owner, a, "continue-branch-check", "Continue the checkout review.", [])
  await idle(first, a.session)
  const branch = "ocfleet/current-fixture"
  const branchOptions = [branch, "main"]
  const [checkout, merge, access, accent] = (await ask(first, firstModel, a,
    { text: "Which Git branch are we currently on?", options: branchOptions },
    { text: "Which branch should we merge into?", options: branchOptions },
    { text: "Which permissions should the exporter use?", options: ["read", "write"] },
    { text: "Which color should the accent use?", options: ["Blue", "Green"] },
  )).filter(card => card.state === "open")
  await host.api(`session/${owner}/agent`, { agent: "plan" })
  for (const text of ["Use Blue for the accent.", "Use write for the exporter.", "Use CSV for the export, maybe."]) {
    await host.api(`session/${owner}/prompt`, { text })
    await idle(host, owner)
  }
  await host.api(`session/${owner}/agent`, { agent: "coordinator" })
  function automaticChoice(thread, question, option, evidence) {
    hostModel.queueCall("answer_question", { worker: thread.worker, session: thread.session, card: question.id, option, evidence })
  }
  automaticChoice(b, bFormat, "JSON", `Use JSON for the export #${bFormat.id.slice(-8)}.`) // No admitted source.
  automaticChoice(b, bFormat, "CSV", "Use CSV for the export, maybe.")
  automaticChoice(a, merge, branch, `Thread branch: ${branch}`)
  automaticChoice(a, access, "write", "Use write for the exporter.")
  automaticChoice(a, checkout, "main", "Thread branch: main")
  automaticChoice(a, checkout, branch, `Thread branch: ${branch}`)
  await host.api(`session/${owner}/prompt`, { text: "Review the pending choices." })
  await idle(host, owner)
  await idle(first, a.session)
  const verified = (await trustedUI("threadView", owner, a)).cards
  assert.equal(verified.find(card => card.id === checkout.id).answer.option, branch)
  assert.ok(verified.filter(card => [merge.id, access.id, accent.id].includes(card.id)).every(card => card.state === "open"))
  assert.equal((await trustedUI("threadView", owner, b)).cards[0].state, "open")

  // Hold the shared lock until the real Coordinator tool and the trusted click both contend for it.
  const lock = spawn("bash", ["-c", 'exec 8>"$1"; "$2" 8; echo ready; cat >/dev/null', "_", join(a.path, "thread.lock"), flock])
  await once(lock.stdout, "data", { signal: AbortSignal.timeout(2000) })
  let click
  try {
    await writeFile(join(folder, "observe-race"), "")
    automaticChoice(a, accent, "Blue", "Use Blue for the accent.")
    await host.api(`session/${owner}/prompt`, { text: "Review the remaining cards." })
    click = trustedUI("userChoice", owner, a, accent.id, "Green").then(() => true, () => false)
    await eventually("the tool and click waiting for the same lock", async () => {
      const pids = await readFile(join(folder, "race-contenders"), "utf8").catch(() => "")
      return new Set(pids.trim().split(/\s+/)).size === 2
    })
  } finally {
    lock.stdin.end()
    await once(lock, "close")
    await rm(join(folder, "observe-race"), { force: true })
  }
  const clickWon = await click
  await idle(host, owner)
  await idle(first, a.session)
  const winner = (await trustedUI("threadView", owner, a)).cards.find(card => card.id === accent.id).answer
  assert.equal(winner.author, clickWon ? "user" : "coordinator")
  assert.equal(winner.option, clickWon ? "Green" : "Blue")
  const accentPrompts = (await messages(first, a.session, "user")).filter(message => message.text.includes(accent.text))
  assert.deepEqual(accentPrompts.map(message => message.id), [winner.promptID])

  // The other thread's same question is still pending. The trusted composer sends the full text once.
  const mixedText = "Use JSON for the export and add a test."
  await trustedUI("threadChat", owner, b, "fixture-draft", mixedText, [bFormat.id])
  await idle(second, b.session)
  assert.equal((await trustedUI("threadView", owner, b)).cards[0].answer.author, "user")
  assert.equal((await messages(second, b.session, "user")).filter(message => message.text === mixedText).length, 1)

  const repeated = await ask(second, secondModel, b,
    { text: "Add a summary?", options: yesNo }, { text: "Add an example?", options: yesNo })
  const initialGroup = repeated.filter(card => card.state === "open").map(card => card.id)
  assert.equal(initialGroup.length, 2)
  await host.api(`session/${owner}/prompt`, { text: "Not sure, yes or no." })
  await idle(host, owner)
  assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").length, 2)
  await second.api(`session/${b.session}/permission`, { action: "read", resources: ["/workspace/CONTEXT.md"] })
  const unrelatedPermission = (await second.api(`session/${b.session}/permission`)).data[0]
  const group = `Yes to all: ${repeated.filter(card => card.state === "open").map(card => `#${card.id.slice(-8)}`).join(", ")}`
  for (const agent of ["build", "plan"]) {
    await host.api(`session/${owner}/agent`, { agent })
    await host.api(`session/${owner}/prompt`, { text: group })
    await idle(host, owner)
    assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").length, 2)
  }
  await host.api(`session/${owner}/agent`, { agent: "coordinator" })
  await host.api(`session/${owner}/prompt`, { text: "yes to all" })
  await idle(host, owner)
  assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").length, 2)
  const unprocessed = (await host.api(`session/${owner}/prompt`, { text: group, resume: false })).data
  assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").length, 2)
  await raise(second, secondModel, b, { text: "Add an appendix?", options: yesNo },
    { text: "Add diagrams?", options: yesNo }, { text: "Include a glossary?", options: yesNo })
  await assert.rejects(trustedUI("threadChat", owner, b, "changed-group", "Yes to all", initialGroup), /group changed/)
  const oversized = (await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open")
  assert.equal(oversized.length, 5)
  await assert.rejects(trustedUI("threadChat", owner, b, "hidden-group", "Yes to all", oversized.map(card => card.id)),
    /No unambiguous group/)
  await host.api(`session/${owner}/inbox/${unprocessed.id}`, undefined, "DELETE")
  const oversizedGroup = `Yes to all: ${(await trustedUI("threadView", owner, b)).cards
    .filter(card => card.state === "open").map(card => `#${card.id.slice(-8)}`).join(", ")}`
  await host.api(`session/${owner}/prompt`, { text: oversizedGroup })
  await idle(host, owner)
  assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").length, 5)
  hostModel.queueCall("send_thread", { worker: b.worker, session: b.session, text: group })
  await host.api(`session/${owner}/prompt`, { text: group })
  await idle(host, owner)
  await idle(second, b.session)
  assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.answer?.option === "Yes").length, 2)
  assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").length, 3)
  assert.equal((await messages(second, b.session, "user")).filter(message => message.text === group).length, 1)
  assert.equal((await second.api(`session/${b.session}/permission`)).data[0].id, unrelatedPermission.id)
  await second.api(`session/${b.session}/permission/${unrelatedPermission.id}/reply`, { decision: "reject" })
  const remaining = (await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").map(card => card.id)
  await trustedUI("threadChat", owner, b, "unchanged-group", "Yes to all", remaining)
  await idle(second, b.session)
  assert.equal((await trustedUI("threadView", owner, b)).cards.filter(card => card.state === "open").length, 0)
  assert.equal((await messages(second, b.session, "user")).filter(message => message.text === "Yes to all").length, 1)

  const lateMixed = "Use JSON for the export and add a regression test."
  const [refreshedFormat] = (await ask(second, secondModel, b, format)).filter(card => card.state === "open")
  const firstEdit = [refreshedFormat.id]
  await trustedUI("userChoice", owner, b, refreshedFormat.id, "CSV")
  await idle(second, b.session)
  const refreshed = (await trustedUI("threadView", owner, b)).cards.find(card => card.id === refreshedFormat.id)
  assert.equal(refreshed.answer.option, "CSV")
  await assert.rejects(trustedUI("threadChat", owner, b, "refreshed-mixed-draft", lateMixed, firstEdit), /CSV · User/)
  assert.ok(!(await messages(second, b.session, "user")).some(message => message.text === lateMixed))

  const cards = await ask(second, secondModel, b, { text: "Publish a sample?", options: yesNo })
  const last = cards.at(-1)
  const race = await Promise.allSettled(yesNo.map(option => trustedUI("userChoice", owner, b, last.id, option)))
  assert.equal(race.filter(result => result.status === "fulfilled").length, 1,
    race.filter(result => result.status === "rejected").map(result => result.reason.message).join("\n"))
  await idle(second, b.session)
  const accepted = (await trustedUI("threadView", owner, b)).cards.at(-1).answer
  assert.equal(accepted.author, "user")
  assert.equal((await messages(second, b.session, "user")).filter(message => message.id === accepted.promptID).length, 1)
  await assert.rejects(trustedUI("threadChat", owner, b, "stale-draft", "No", [last.id]), /no longer open/)
  await rm(b.portFile)
  const offline = await trustedUI("threadView", owner, b)
  assert.equal(offline.connected, false)
  assert.deepEqual(offline.cards.at(-1).answer, accepted)
  await b.connect()
  command("resolve", b.worker)
  await trustedUI("threadChat", owner, b, "ordinary-reopen", "Continue with the checks.", [])
  await idle(second, b.session)
  assert.equal(JSON.parse(await readFile(join(b.path, "metadata.json"))).resolvedAt, null)

  const [steeredExport, steeredCache] = (await ask(second, secondModel, b, format,
    { text: "What format should the cache use?", options: format.options })).filter(card => card.state === "open")
  const steeredTexts = ["Use JSON for the export and add a test.", "Use CSV for the cache."]
  const localNote = "That is all for now."
  const followUp = "After these choices, run the smoke check."
  const beforePrompts = new Set((await messages(second, b.session, "user")).map(message => message.id))
  const beforeSteering = hostModel.requests.length
  const releaseSteering = hostModel.hold()
  try {
    await host.api(`session/${owner}/prompt`, { text: "Review the checks I send during this turn." })
    await eventually("Coordinator is busy", () => hostModel.requests.length > beforeSteering)
    for (const text of [...steeredTexts, localNote]) {
      await host.api(`session/${owner}/prompt`, { text, delivery: "steer" })
    }
    await host.api(`session/${owner}/synthetic`, reportBody(b, {
      kind: "turn", turn: { id: "msg_steeringFixture" }, outcome: "succeeded", text: "An unrelated status update.", reply: false,
    }))
    hostModel.queueCall("coordinator_plan", {})
    for (const text of [...steeredTexts, followUp]) {
      hostModel.queueCall("send_thread", { worker: b.worker, session: b.session, text })
    }
  } finally { releaseSteering() }
  await idle(host, owner)
  await idle(second, b.session)
  const steered = (await trustedUI("threadView", owner, b)).cards
  assert.equal(steered.find(card => card.id === steeredExport.id).answer?.option, "JSON")
  assert.equal(steered.find(card => card.id === steeredCache.id).answer?.option, "CSV")
  const steeringPrompts = (await messages(second, b.session, "user")).filter(message => !beforePrompts.has(message.id))
  assert.deepEqual(steeringPrompts.reverse().map(message => message.text), [...steeredTexts, followUp])
  await host.api(`debug/location?${locationQuery}`, undefined, "DELETE")
  assert.deepEqual((await trustedUI("coordinatorCards", owner)).find(item => item.card.id === last.id).card.answer, accepted)
})
