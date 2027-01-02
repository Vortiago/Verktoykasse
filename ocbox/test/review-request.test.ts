import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { requestReview, reviewGitHub, reviewRequestEndpoint } from "../proxy/review-request.ts"
import { sameReviewModel } from "../review/authority.ts"

const repository = "example/project"
const head = "a".repeat(40)
const model = "fixture/provider-model#high"

async function fixture(t: TestContext, suffix = "00000001", number = 17) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ocfleet-pr-review-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const worker = `ocbox-${suffix}`
  const branch = `ocfleet/${suffix}`
  const record = join(root, worker)
  const profiles = join(root, "profiles")
  await Promise.all([mkdir(record), mkdir(profiles)])
  const binding = { worker, owner: "ses_owner", session: "ses_worker", container: "b".repeat(64) }
  const policy = { label: "example-review", check: "Example review" }
  const authority = { binding, repository, profile: "Demo", project: root, model, ...policy }
  const approve = (snapshot: object = authority) => writeFile(join(record, "pr-review-authority.json"), JSON.stringify(snapshot))
  const profile = (overrides: object = {}) => writeFile(join(profiles, "Demo.json"), JSON.stringify({
    directory: root, repository, prReview: policy, ...overrides,
  }))
  const route = (overrides: object = {}) => writeFile(join(record, "route.json"), JSON.stringify({ repository, model, profile: "Demo", ...overrides }))
  await Promise.all([profile(), route()])
  const current = { thread: { ...binding }, assignment: { project: root, model, branch, resolvedAt: undefined as number | undefined } }
  const live = { id: binding.session, time: { created: 1 }, location: { directory: "/workspace" },
    model: { providerID: "fixture", id: "provider-model", variant: "high" } }
  const pr = {
    number, url: `https://github.com/${repository}/pull/${number}`,
    state: "OPEN", isDraft: true, headRefName: branch, headRefOid: head, isCrossRepository: false,
    author: { login: "host-account" },
    labels: [] as { name: string }[], reviewRequests: [] as unknown[],
    statusCheckRollup: [] as { name: string, status?: string, conclusion?: string }[],
    reviews: [] as { commit: { oid: string }, state: string, body?: string }[],
  }
  const calls: string[][] = []
  let lost = false
  let unavailable = false
  let afterView: () => void | Promise<void> = () => {}
  let checked = head
  let pushed = head
  const account = { login: "host-account", id: 21, type: "User" }
  const repo = { full_name: repository, id: 31, owner: { login: "example", id: 41, type: "Organization" } }
  const rest = { number, state: "open", draft: true, merged: false, user: { ...account }, base: { repo },
    head: { repo: { ...repo, owner: { ...repo.owner } }, ref: branch, sha: head } }
  const history = [pr]
  const gh = reviewGitHub(async args => {
    calls.push(args)
    if (args[1] === "list") {
      if (unavailable) throw new Error("Fixture GitHub read failed")
      assert.ok(args.includes("all"))
      return JSON.stringify(history)
    }
    if (args[1] === "view") {
      const snapshot = JSON.stringify(pr)
      await afterView()
      return snapshot
    }
    if (args.at(-1) === `repos/${repository}/pulls/${number}`) return JSON.stringify(rest)
    if (args.at(-1) === "user") return JSON.stringify(account)
    if (args.includes("GET")) return JSON.stringify({ ref: `refs/heads/${branch}`, object: { sha: pushed, type: "commit" } })
    if (lost) throw new Error("Fixture lost the GitHub response")
    return "[]"
  })
  const request = requestReview(record, repository, gh,
    async (thread, expectedBranch, expectedHead, _signal, approvedModel) => {
      assert.deepEqual(thread, binding)
      assert.equal(expectedBranch, branch)
      assert.equal(approvedModel, model)
      return expectedHead === checked && !!sameReviewModel(live, approvedModel)
    }, async () => current, profiles)
  return { request, approve, record, calls, pr, current, rest, history, authority, profile, policy, route, live,
    loseResponse: () => { lost = true },
    setUnavailable: (value: boolean) => { unavailable = value },
    changeDuringView: (action: () => void | Promise<void>) => { afterView = action },
    setHead: (value: string) => { checked = value },
    setPushedHead: (value: string) => { pushed = value },
  }
}

const signal = () => AbortSignal.timeout(5_000)
const mutations = (calls: string[][]) => calls.filter(args => args[0] === "api" && args.includes("POST"))

test("only authorised workers can request one review each, including simultaneous PRs", async t => {
  const first = await fixture(t)
  const second = await fixture(t, "00000002", 28)
  assert.equal(await first.request(head, signal()), "ineligible")
  assert.deepEqual(first.calls, [])
  await Promise.all([first.approve(), second.approve()])
  const statuses = await Promise.all([
    first.request(head, signal()), first.request(head, signal()), second.request(head, signal()),
  ])
  assert.deepEqual(statuses.slice(0, 2).sort(), ["attempted", "requested"])
  assert.equal(statuses[2], "requested")
  for (const [calls, number] of [[first.calls, 17], [second.calls, 28]] as const) {
    assert.deepEqual(mutations(calls), [["api", "--hostname", "github.com", "--method", "POST",
      `repos/example/project/issues/${number}/labels`, "--raw-field", "labels[]=example-review"]])
  }
})

test("the exact original approval and model must still match before spending a review", async t => {
  for (const change of ["legacy", "legacy watch", "profile removed", "policy removed", "policy changed", "profile changed",
    "repository changed", "route model changed", "recorded branch changed", "recorded model changed", "live effort changed"]) {
    await t.test(change, async t => {
      const worker = await fixture(t)
      await worker.approve()
      if (change === "legacy" || change === "legacy watch") {
        const { binding, repository, label, check } = worker.authority
        await worker.approve({ binding, repository, label, check,
          ...(change === "legacy watch" ? { profile: "Demo", watch: { reviewer: "example[bot]", requiredPrefix: "Important:" } } : {}) })
      }
      if (change === "profile removed") worker.changeDuringView(() => rm(join(worker.authority.project, "profiles", "Demo.json")))
      if (change === "policy removed") worker.changeDuringView(() => worker.profile({ prReview: undefined }))
      if (change === "policy changed") worker.changeDuringView(() => worker.profile({ prReview: { ...worker.policy, label: "other-review" } }))
      if (change === "profile changed") worker.changeDuringView(() => worker.route({ profile: "Other" }))
      if (change === "repository changed") worker.changeDuringView(() => worker.profile({ repository: "example/other" }))
      if (change === "route model changed") worker.changeDuringView(() => worker.route({ model: "fixture/provider-model#medium" }))
      if (change === "recorded branch changed") worker.changeDuringView(() => { worker.current.assignment.branch = "ocfleet/other" })
      if (change === "recorded model changed") worker.changeDuringView(async () => {
        worker.current.assignment.model = "fixture/provider-model#medium"
        await worker.route({ model: worker.current.assignment.model })
      })
      if (change === "live effort changed") worker.changeDuringView(() => { worker.live.model.variant = "medium" })
      assert.equal(await worker.request(head, signal()), "ineligible")
      assert.deepEqual(mutations(worker.calls), [])
      if (change.startsWith("legacy")) assert.deepEqual(worker.calls, [])
    })
  }
})

test("labels require the real same-repository head and the repository owner or verified account as PR author", async t => {
  for (const field of ["repository ID", "repository owner", "foreign author", "actor type", "unverified login", "draft state", "replacement"]) {
    await t.test(field, async t => {
      const worker = await fixture(t)
      await worker.approve()
      if (field === "repository ID") worker.rest.head.repo.id++
      if (field === "repository owner") worker.rest.head.repo.owner.id++
      if (field === "foreign author") worker.rest.user.id++
      if (field === "actor type") worker.rest.user.type = "Bot"
      if (field === "unverified login") worker.rest.user.login = "someone-else"
      if (field === "draft state") worker.rest.draft = false
      if (field === "replacement") worker.history.push({ ...worker.pr, number: 16, state: "MERGED" })
      assert.equal(await worker.request(head, signal()), "ineligible")
      assert.deepEqual(mutations(worker.calls), [])
    })
  }
  await t.test("personal repository owner can be verified without looking up the host account", async t => {
    const worker = await fixture(t)
    await worker.approve()
    const owner = { login: "example", id: 41, type: "User" }
    worker.pr.author.login = owner.login
    worker.rest.user = owner
    worker.rest.head.repo.owner = owner
    worker.rest.base.repo.owner = owner
    assert.equal(await worker.request(head, signal()), "requested")
    assert.ok(!worker.calls.some(args => args.at(-1) === "user"))
  })
  await t.test("a previously watched PR blocks a replacement even when omitted from the list", async t => {
    const worker = await fixture(t)
    await worker.approve()
    await writeFile(join(worker.record, "pr-review-delivery.json"), JSON.stringify({
      binding: worker.current.thread, repository, pr: 16, closed: true,
    }))
    assert.equal(await worker.request(head, signal()), "ineligible")
    assert.deepEqual(mutations(worker.calls), [])
  })
})

test("changed head, ownership, session, container, fork or draft state cannot authorise a label", async t => {
  for (const field of ["head", "owner", "session", "container", "resolved", "fork", "draft", "remote head", "branch tip", "repository"]) {
    await t.test(field, async t => {
      const worker = await fixture(t)
      await worker.approve()
      if (field === "head") worker.changeDuringView(() => worker.setHead("c".repeat(40)))
      if (field === "owner") worker.changeDuringView(() => { worker.current.thread.owner = "ses_else" })
      if (field === "session") worker.current.thread.session = "ses_else"
      if (field === "container") worker.current.thread.container = "d".repeat(64)
      if (field === "resolved") worker.current.assignment.resolvedAt = 100
      if (field === "fork") worker.pr.isCrossRepository = true
      if (field === "draft") worker.pr.isDraft = false
      if (field === "remote head") worker.pr.headRefOid = "e".repeat(40)
      if (field === "branch tip") worker.setPushedHead("f".repeat(40))
      if (field === "repository") worker.pr.url = "https://github.com/other/project/pull/17"
      assert.equal(await worker.request(head, signal()), "ineligible")
      assert.deepEqual(mutations(worker.calls), [])
    })
  }
})

test("existing review activity is skipped and an ambiguous label write is never repeated", async t => {
  const worker = await fixture(t)
  await worker.approve()
  worker.pr.statusCheckRollup.push({ name: "Example review" })
  assert.equal(await worker.request(head, signal()), "already covered")
  worker.pr.statusCheckRollup.length = 0
  worker.pr.reviews.push({ commit: { oid: head }, state: "APPROVED" })
  assert.equal(await worker.request(head, signal()), "already covered")
  worker.pr.reviews.length = 0
  worker.pr.reviewRequests.push({})
  assert.equal(await worker.request(head, signal()), "already covered")
  worker.pr.reviewRequests.length = 0
  worker.pr.statusCheckRollup.push({ name: "Example review", status: "COMPLETED", conclusion: "SKIPPED" })
  worker.pr.reviews.push({ commit: { oid: head }, state: "COMMENTED", body: " " })
  worker.loseResponse()
  await assert.rejects(worker.request(head, signal()), /lost the GitHub response/)
  assert.equal(await worker.request(head, signal()), "attempted")
  worker.pr.labels.push({ name: "Example-Review" })
  assert.equal(await worker.request(head, signal()), "already covered")
  worker.pr.labels.length = 0
  assert.equal(await worker.request(head, signal()), "attempted")
  assert.equal(mutations(worker.calls).length, 1)
})

test("a failed preflight read leaves the request available when GitHub recovers", async t => {
  const worker = await fixture(t)
  await worker.approve()
  worker.setUnavailable(true)
  await assert.rejects(worker.request(head, signal()), /GitHub read failed/)
  assert.deepEqual(mutations(worker.calls), [])
  worker.setUnavailable(false)
  assert.equal(await worker.request(head, signal()), "requested")
  assert.equal(mutations(worker.calls).length, 1)
})

test("the proxy endpoint accepts a commit only, never arbitrary GitHub input", async t => {
  const worker = await fixture(t)
  const handler = reviewRequestEndpoint(worker.record, repository, worker.request)
  const server = createServer((request, response) => void handler(request, response))
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const post = (body: object) => fetch(`http://127.0.0.1:${address.port}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })
  for (const body of [{ head, label: "arbitrary" }, { head, number: 42 }, { head, repository: "elsewhere/target" },
    { head: "main" }, { head, body: "arbitrary instructions" }]) {
    assert.equal((await post(body)).status, 400)
  }
  assert.deepEqual(worker.calls, [])
  assert.equal((await post({ head })).status, 409)
  await worker.approve()
  const response = await post({ head })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), "requested\n")
})

test("the host launcher grants only the configured owner and original session", async t => {
  const root = await mkdtemp(join(tmpdir(), "ocfleet-review-authority-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const worker = "ocbox-00000001"
  const binding = { worker, owner: "ses_owner", session: "ses_worker", container: "b".repeat(64) }
  const state = join(root, "state")
  const config = join(root, "config")
  const record = join(state, "ocbox", worker)
  const profiles = join(config, "ocbox", "projects")
  const bin = join(root, "bin")
  await Promise.all([record, profiles, bin].map(path => mkdir(path, { recursive: true })))
  const directory = await realpath(root)
  const metadata = { worker, session: binding.session, project: directory, branch: "ocfleet/00000001", model }
  const prReview = { label: "example-review", check: "Example review" }
  const profile = (overrides: object = {}) =>
    writeFile(join(profiles, "Demo.json"), JSON.stringify({ directory, repository, prReview, ...overrides }))
  // Only the launcher's rootless prerequisite is needed to write this host record.
  await Promise.all([
    writeFile(join(bin, "podman"), '#!/bin/sh\n[ "$1" = info ] || exit 99\nprintf "true false\\n"\n', { mode: 0o700 }),
    // BusyBox flock lacks -w; this fixture has no competing process.
    writeFile(join(bin, "flock"), '#!/bin/sh\n[ "$1:$2:$3" = "-w:30:8" ] || exit 99\nPATH=${PATH#*:} exec flock -n 8\n', { mode: 0o700 }),
    writeFile(join(record, "coordinator"), `${binding.owner}\n`),
    writeFile(join(record, "container"), `${binding.container}\n`),
    writeFile(join(record, "metadata.json"), JSON.stringify(metadata)),
    writeFile(join(record, "route.json"), JSON.stringify({ repository, model, profile: "Demo" })),
    profile(),
  ])
  const launcher = fileURLToPath(new URL("../ocbox.sh", import.meta.url))
  const launch = (args: string[], overrides: NodeJS.ProcessEnv = {}) => spawnSync("bash", [launcher, ...args], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_STATE_HOME: state, XDG_CONFIG_HOME: config,
      OPENCODE_SESSION_ID: binding.owner, OCBOX_SESSION: binding.session, ...overrides },
    encoding: "utf8",
  })
  const approve = (overrides?: NodeJS.ProcessEnv) => launch(["allow-pr-review", worker, "Demo"], overrides)
  const authority = join(record, "pr-review-authority.json")
  assert.equal(approve({ OPENCODE_SESSION_ID: "ses_other" }).status, 1)
  assert.equal(approve({ OCBOX_SESSION: "ses_other" }).status, 1)
  await profile({ repository: "other/project" })
  assert.equal(approve().status, 1)
  await profile()
  await writeFile(join(profiles, "Other.json"), await readFile(join(profiles, "Demo.json")))
  assert.equal(launch(["allow-pr-review", worker, "Other"]).status, 1)
  await assert.rejects(readFile(authority), { code: "ENOENT" })
  const result = approve()
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(await readFile(authority, "utf8")), { binding, repository, ...prReview, profile: "Demo", project: directory, model })
  const watch = { reviewer: "example-review[bot]", requiredPrefix: "[Required] " }
  await profile({ prReview: { ...prReview, watch } })
  const optIn = approve()
  assert.equal(optIn.status, 0, optIn.stderr)
  assert.deepEqual(JSON.parse(await readFile(authority, "utf8")), {
    binding, repository, ...prReview, profile: "Demo", project: directory, model, watch,
  })
  await writeFile(join(record, "metadata.json"), JSON.stringify({ ...metadata, resolvedAt: 100 }))
  assert.equal(approve().status, 1)
  await profile({ directory: fileURLToPath(new URL("../../", import.meta.url)), prReview: { ...prReview, watch } })
  const receipt = launch(["spawn", "--project", "Demo", "--model", "fixture/model#high", "--allow-pr-review",
    "--request-id", "fixture-request", "--", "fixture task"])
  assert.equal(receipt.status, 1)
  assert.match(receipt.stderr, /use allow-pr-review after a launch with --request-id/)
})
