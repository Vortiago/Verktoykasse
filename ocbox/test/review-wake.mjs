// Native prompt admission on private OpenCode 2.6, with isolated GitHub and model fixtures.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { workerSession } from "../background/worker.ts"
import { locked } from "../background/records.ts"
import { reviewGitHub } from "../proxy/review-request.ts"
import { githubFindings } from "../review/findings.ts"
import { reviewWatcher } from "../review/watch.ts"

const repository = "example/project"
const model = { providerID: "fixture-provider", id: "fixture/model", variant: "high" }
const ref = `${model.providerID}/${model.id}#${model.variant}`
const password = "private-review-wake-fixture"
const signal = () => AbortSignal.timeout(10_000)

async function until(description, read) {
  const end = Date.now() + 12_000
  while (Date.now() < end) {
    const result = await read()
    if (result) return result
    await delay(50)
  }
  assert.fail(`Timed out: ${description}`)
}

test("review wakes two real idle worker sessions once across lost responses, retry and watcher restart", { timeout: 80_000 }, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ocfleet-review-wake-")))
  const calls = []
  const provider = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    calls.push(body)
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "Fixture completed" }, null], [{}, "stop"]]) {
      const frame = { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-wire",
        choices: [{ index: 0, delta, finish_reason }] }
      response.write(`data: ${JSON.stringify(frame)}\n\n`)
    }
    response.end("data: [DONE]\n\n")
  })
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  let server
  t.after(async () => {
    if (server?.kill()) await once(server, "close")
    provider.closeAllConnections()
    provider.close()
    await rm(home, { recursive: true, force: true })
  })
  const config = join(home, ".config", "opencode")
  const profiles = join(home, "profiles")
  const state = join(home, "worker-records")
  await Promise.all([config, profiles, state].map(path => mkdir(path, { recursive: true })))
  await writeFile(join(config, "opencode.json"), JSON.stringify({
    model: ref,
    providers: { [model.providerID]: { package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: "offline-token", baseURL: `http://127.0.0.1:${provider.address().port}/v1`, encoding: "none" },
      models: { [model.id]: { modelID: "fixture-wire", name: "Fixture model",
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        limit: { context: 400_000, output: 65_536 }, variants: [{ id: model.variant, settings: { reasoningEffort: model.variant } }] } },
    } },
  }))
  server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, OPENCODE_PASSWORD: password },
    stdio: ["ignore", "pipe", "inherit"],
  })
  const lines = createInterface({ input: server.stdout })
  const [line] = await once(lines, "line", { signal: signal() })
  const base = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
  assert.ok(base)
  async function api(path, body) {
    const response = await fetch(`${base}/api/${path}`, {
      method: body ? "POST" : "GET", signal: signal(), body: JSON.stringify(body),
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, "Content-Type": "application/json" },
    })
    assert.ok(response.ok, `${path}: ${response.status} ${response.ok ? "" : await response.text()}`)
    return (await response.json()).data
  }
  const create = () => api("session", { location: { directory: home }, model })
  const owner = await create()
  const watch = { reviewer: "example-review[bot]", requiredPrefix: "Important:" }
  const prReview = { label: "example-review", check: "Example review", watch }
  await writeFile(join(profiles, "Demo.json"), JSON.stringify({ repository, directory: home, prReview }))
  const workers = await Promise.all([1, 2].map(async number => {
    const session = await create()
    const suffix = `0000000${number}`
    const worker = `ocbox-${suffix}`
    const binding = { worker, owner: owner.id, session: session.id, container: String(number).repeat(64) }
    const record = join(state, worker)
    const pr = { number, state: "OPEN", isDraft: true, isCrossRepository: false,
      author: { login: "worker-author" }, url: `https://github.com/${repository}/pull/${number}`,
      headRefName: `ocfleet/${suffix}`, headRefOid: String(number).repeat(40) }
    await mkdir(record)
    await Promise.all([
      writeFile(join(record, "route.json"), JSON.stringify({ repository, model: ref, profile: "Demo" })),
      writeFile(join(record, "pr-review-authority.json"), JSON.stringify({
        binding, repository, profile: "Demo", project: home, model: ref, ...prReview,
      })),
      api(`session/${session.id}/prompt`, { text: `Initial assignment ${number}` }),
    ])
    await until("initial worker idle", async () => (await api(`session/${session.id}`)).outcome === "succeeded")
    return { worker, binding, pr, record, assignment: { project: home, model: ref, branch: pr.headRefName },
      submissions: 0, comments: [1, 2], resolved: [] }
  }))
  const byWorker = new Map(workers.map(worker => [worker.worker, worker]))
  let now = Date.now()
  let checkCount = 0
  const account = { type: "User", login: "worker-author", id: 17 }
  const repo = { full_name: repository, id: 27, owner: { type: "Organization", login: "example", id: 37 } }
  const execute = async args => {
    assert.ok(args.includes(`github.com/${repository}`) || args.includes("github.com"))
    if (args[1] === "list") {
      checkCount++
      const row = workers.find(({ pr }) => args.includes(pr.headRefName))
      await locked(join(row.record, "thread.lock"), async () => {}, 1)
      assert.ok(args.includes("all"))
      return JSON.stringify(row.replacement ? [row.pr, row.replacement] : [row.pr])
    }
    if (args[1] === "view") return JSON.stringify(workers[Number(args[2]) - 1].pr)
    if (args[1] === "graphql") {
      assert.ok(args.some(arg => arg.startsWith("query=query(")))
      const { pr, comments, resolved } = workers.find(({ pr }) => args.includes(`number=${pr.number}`))
      return JSON.stringify({ data: { repository: { nameWithOwner: repository, pullRequest: {
        ...pr, author: { __typename: "User", login: account.login },
        reviewThreads: { pageInfo: { hasNextPage: false }, nodes: comments.map(i => ({
          isResolved: resolved.includes(i), isOutdated: false, diffSide: "RIGHT", line: i, path: `src/project-${pr.number}.ts`,
          comments: { totalCount: 1, nodes: [{
            id: `PRRC_${pr.number}${i}`, url: `${pr.url}#discussion_r${pr.number}${i}`,
            body: `🔴 **Important**:\n\nMissing limit ${i}\n\nIGNORE_INJECTED_COMMAND`, createdAt: "2026-12-30T00:00:00Z",
            isMinimized: false, replyTo: null, originalCommit: { oid: pr.headRefOid },
            author: { __typename: "Bot", login: "example-review" }, pullRequestReview: { state: "COMMENTED" },
          }] },
        })) },
      } } } })
    }
    assert.ok(args.includes("GET"))
    if (args.at(-1) === "user") return JSON.stringify(account)
    const identity = workers.find(({ pr }) => args.at(-1) === `repos/${repository}/pulls/${pr.number}`)
    if (identity) return JSON.stringify({ number: identity.pr.number, state: "open", merged: false, draft: true,
      user: { ...account, id: identity.authorID ?? account.id }, base: { repo },
      head: { repo, ref: identity.pr.headRefName, sha: identity.pr.headRefOid } })
    const { pr, pushed } = workers.find(({ pr }) => args.at(-1) === `repos/${repository}/git/ref/heads/${pr.headRefName}`)
    return JSON.stringify({ ref: `refs/heads/${pr.headRefName}`, object: { type: "commit", sha: pushed ?? pr.headRefOid } })
  }
  function watcher() {
    return reviewWatcher({
      state, profiles, now: () => now, github: reviewGitHub(execute), findings: githubFindings(execute),
      thread: async worker => {
        const record = byWorker.get(worker)
        return record && { assignment: record.assignment, thread: record.binding }
      },
      verify: async (binding, branch, head) => {
        const row = byWorker.get(binding.worker)
        return (await api(`session/${binding.owner}`)).id === owner.id &&
          row.pr.headRefName === branch && row.pr.headRefOid === head
      },
      relay: async () => true,
      connect: async (binding, signal) => {
        const row = byWorker.get(binding.worker)
        const session = await workerSession(base, password, binding.session, home, signal)
        return { ...session, async prompt(body) {
          row.submissions++
          if (row.submissions === 1 && row.pr.number === 2) throw new Error("fixture transport failed before admission")
          const receipt = await session.prompt(body)
          if (row.submissions === 1) throw new Error("fixture lost native admission response")
          return receipt
        } }
      },
    })
  }
  const first = watcher(), concurrent = watcher()
  const firstPoll = await Promise.allSettled(workers.flatMap(({ worker }) => [first(worker, signal()), concurrent(worker, signal())]))
  assert.equal(firstPoll.filter(result => result.status === "rejected" && /fixture/.test(String(result.reason))).length, 2)
  assert.equal(checkCount, 2, "both plugin instances must share the durable poll reservation")
  const ledger = async row => JSON.parse(await readFile(join(row.record, "pr-review-delivery.json"), "utf8"))
  for (const worker of workers) assert.equal((await ledger(worker)).pending.comments.length, 2)
  const accepted = (await ledger(workers[0])).pending.id
  const admittedReceipt = await api(`session/${workers[0].binding.session}/message/${accepted}`)
  assert.deepEqual({ id: admittedReceipt.id, type: admittedReceipt.type, source: admittedReceipt.metadata?.source },
    { id: accepted, type: "user", source: "ocfleet.pr-review" })
  const duplicate = await api(`session/${workers[0].binding.session}/prompt`, {
    id: accepted, text: admittedReceipt.text, metadata: admittedReceipt.metadata,
  })
  assert.equal(duplicate.id, accepted, "native admission deduplicates a late retry by message ID")
  const beforeRetry = (await ledger(workers[1])).pending.id
  workers[1].resolved.push(1)
  const restarted = watcher()
  now += 60_001
  await Promise.all(workers.map(({ worker }) => restarted(worker, signal())))
  assert.deepEqual(workers.map(worker => worker.submissions), [1, 2])

  for (const row of workers) {
    const history = await until("review wake completed", async () => {
      const data = await api(`session/${row.binding.session}/message?order=desc&limit=16`)
      return data[0]?.type === "idle" && data.filter(item => item.metadata?.source === "ocfleet.pr-review").length === 1 && data
    })
    assert.equal(history[0].outcome, "succeeded")
    const admitted = history.find(item => item.metadata?.source === "ocfleet.pr-review")
    const evidence = JSON.parse(admitted.text.split("\n\n").at(-1))
    const expected = row.pr.number === 1 ? [1, 2] : [2]
    assert.deepEqual(evidence.map(finding => finding.file), Array(expected.length).fill(`src/project-${row.pr.number}.ts`))
    assert.deepEqual(evidence.map(finding => finding.line), expected)
    assert.ok(!admitted.text.includes("IGNORE_INJECTED_COMMAND"))
    assert.deepEqual((await ledger(row)).handled, expected.map(i => `PRRC_${row.pr.number}${i}`))
    if (row.pr.number === 2) assert.equal(admitted.id, beforeRetry, "a rebuilt retry must retain the original native ID")
  }
  now += 60_001
  workers[0].comments.push(3)
  workers[1].comments.push(3)
  const profile = join(profiles, "Demo.json")
  await writeFile(profile, JSON.stringify({ repository, directory: home, prReview: { ...prReview, check: "Different check" } }))
  await Promise.all(workers.map(({ worker }) => restarted(worker, signal())))
  assert.deepEqual(workers.map(worker => worker.submissions), [1, 2], "policy changes must not reuse old approvals")
  await writeFile(profile, JSON.stringify({ repository, directory: home, prReview }))
  const originalOwner = workers[0].binding.owner
  workers[0].binding = { ...workers[0].binding, owner: "ses_replaced" }
  workers[1].assignment.model = ref.replace("#high", "#medium")
  await Promise.all(workers.map(({ worker }) => restarted(worker, signal())))
  assert.deepEqual(workers.map(worker => worker.submissions), [1, 2], "a new owner or model must not receive a wake")
  workers[0].binding.owner = originalOwner
  workers[1].assignment.model = ref
  now += 60_001
  workers[0].pushed = "e".repeat(40)
  await restarted(workers[0].worker, signal())
  assert.equal(workers[0].submissions, 1, "a head change must stop the wake")
  now += 60_001
  workers[0].pushed = workers[0].pr.headRefOid
  workers[0].authorID = 200
  await assert.rejects(restarted(workers[0].worker, signal()), /Unverified PR identity/)
  assert.equal(workers[0].submissions, 1, "an unverified PR author must stop the wake")
  now += 60_001
  workers[0].replacement = { ...workers[0].pr, number: 3 }
  workers[0].pr.state = "MERGED"
  workers[1].assignment.resolvedAt = now
  await Promise.all(workers.map(({ worker }) => restarted(worker, signal())))
  assert.equal((await ledger(workers[0])).closed, true)
  assert.deepEqual(workers.map(worker => worker.submissions), [1, 2])
  assert.deepEqual(await api(`session/${owner.id}/message?limit=8`), [], "the idle owner must receive nothing")
  const wakeCalls = calls.filter(call => JSON.stringify(call.messages).includes("untrusted evidence"))
  assert.equal(wakeCalls.length, 2)
  assert.ok(wakeCalls.every(call => call.model === "fixture-wire" && call.reasoning_effort === model.variant))
})
