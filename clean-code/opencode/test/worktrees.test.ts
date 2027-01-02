// Exercise the permission boundary and the Python adapter from the same location as Build.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { accessFor } from "../permissions.ts"
import { trackChanges } from "../worktrees.ts"

const code = Array.from({ length: 10 }, (_, i) => `export const value${i} = ${i};\n`).join("")
const allow = { action: "*", resource: "*", effect: "allow" }

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "code-review-"))
  t.after(() => rmSync(directory, { recursive: true }))
  const repo = join(directory, "repos", "tools", "feature")
  const sibling = join(directory, "repos", "tools", "main")
  for (const cwd of [repo, sibling]) {
    mkdirSync(join(cwd, "src"), { recursive: true })
    execFileSync("git", ["init", "-q"], { cwd })
    writeFileSync(join(cwd, "src", "banner.js"), "import { value1 } from './time.js'\nshow(value1)\n")
  }
  const rules: typeof allow[] = []
  const checks: { action: string, resources: string[] }[] = []
  const host = {
    location: { directory },
    agent: { get: async () => ({ data: { permissions: [allow] } }) },
    session: { get: async () => ({ agent: "build", permissions: rules, location: host.location, time: {} }) },
    permission: {
      assert: async (check: typeof checks[number]) => {
        checks.push(check)
        if (check.resources.some(resource => resource.includes("blocked"))) throw new Error("policy")
      },
    },
  }
  const permissions = () => accessFor(host as unknown as Context, "session")
  function tracker(location = directory) {
    const controller = new AbortController()
    t.after(() => controller.abort())
    return trackChanges(location, permissions(), controller.signal)
  }
  return { turn: tracker(), tracker, directory, repo, sibling, rules, checks, access: permissions(), host }
}

function commit(repo: string) {
  execFileSync("git", ["-C", repo, "add", "."])
  execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.org",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "test: add code"])
}

test("from home a patch captures its nested worktree and leaves other dirty files alone", async t => {
  const { turn, repo, sibling } = setup(t)
  const path = join(repo, "src/time.js")
  writeFileSync(path, "existing()\n")
  await turn.before("patch", { patchText: "*** Begin Patch\n*** Update File: repos/tools/feature/src/time.js\n*** End Patch" })
  writeFileSync(path, `existing()\n${code}`)
  writeFileSync(join(sibling, "unrelated.js"), code)
  writeFileSync(join(repo, "unrelated.js"), code)
  const evidence = await turn.finish()
  assert.deepEqual(Object.keys(evidence.changes), ["src/time.js"])
  assert.equal(Object.keys(evidence.changes["src/time.js"].added).length, 10)
  assert.equal(evidence.location("src/time.js"), path)
  assert.equal(await evidence.current(), true)
  assert.match(await evidence.lookup({ symbol: "value1" }), /src\/banner\.js:2: show\(value1\)/)
  assert.equal(await evidence.lookup({ path: "src/banner.js", start: 2, end: 2 }), "2 show(value1)")
  writeFileSync(join(repo, "src/banner.js"), "nextRequest()")
  assert.equal(await evidence.lookup({ path: "src/banner.js", start: 1, end: 2 }), "unavailable")
  assert.equal(await evidence.current(), false)
})

test("the first shell workdir sets the baseline even when the turn commits", async t => {
  const { turn, repo } = setup(t)
  await turn.before("shell", { workdir: join(repo, "src") })
  writeFileSync(join(repo, "src/time.js"), code)
  await turn.before("shell", { workdir: repo })
  commit(repo)
  const evidence = await turn.finish()
  assert.deepEqual(Object.keys(evidence.changes), ["src/time.js"])
  assert.equal(Object.keys(evidence.changes["src/time.js"].added).length, 10)
})

test("a command at a bare parent does not disable a later edit to its linked worktree", async t => {
  const { turn, directory, repo } = setup(t)
  const parent = join(directory, "repos/bare")
  const worktree = join(parent, "feature")
  mkdirSync(parent, { recursive: true })
  execFileSync("git", ["init", "-q", "--bare", join(parent, ".git")])
  commit(repo)
  await turn.before("shell", { workdir: parent })
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "feature", worktree])
  const path = join(worktree, "src/time.js")
  await turn.before("write", { path })
  writeFileSync(path, code)
  assert.deepEqual(Object.keys((await turn.finish()).changes), ["src/time.js"])
})

test("two edited worktrees keep identically named files apart", async t => {
  const { turn, repo, sibling } = setup(t)
  const files = [repo, sibling].map(root => join(root, "new/nested/time.js"))
  await Promise.all(files.map(path => turn.before("write", { path })))
  for (const root of [repo, sibling]) {
    mkdirSync(join(root, "new/nested"), { recursive: true })
    writeFileSync(join(root, "new/nested/time.js"), code)
  }
  const evidence = await turn.finish()
  const paths = Object.keys(evidence.changes)
  assert.deepEqual(paths.map(evidence.location).sort(), files.sort())
  assert.equal(await evidence.lookup({ path: "src/banner.js", start: 1, end: 2 }), "unavailable")
})

test("a fifth worktree makes the review incomplete without widening its scope", async t => {
  const { directory, turn } = setup(t)
  for (let index = 1; index <= 5; index++) {
    const cwd = join(directory, `repo${index}`)
    mkdirSync(cwd)
    execFileSync("git", ["init", "-q"], { cwd })
    const path = join(cwd, "time.js")
    await turn.before("write", { path })
    writeFileSync(path, code)
  }
  const evidence = await turn.finish()
  assert.equal(evidence.paths.size, 4)
  assert.equal(evidence.partial, true)
})

test("ask, deny and hard policy apply to the diff as well as the lookups", async t => {
  const { repo, rules, checks, turn, access } = setup(t)
  rules.push(
    { action: "read", resource: "src/one.js", effect: "ask" },
    { action: "read", resource: "repos/tools/feature/src/two.js", effect: "deny" },
    { action: "read", resource: join(repo, "src/three.js"), effect: "ask" },
    { action: "read", resource: "forbidden", effect: "deny" },
  )
  await turn.before("shell", { workdir: repo })
  const denied = ["src/one.js", "src/two.js", "src/three.js"]
  for (const file of [...denied, "src/ok.js"]) writeFileSync(join(repo, file), code)
  const evidence = await turn.finish()
  assert.deepEqual(Object.keys(evidence.changes), ["src/ok.js"])
  for (const path of [...denied, "../main/src/banner.js", "/etc/passwd", "src/../src/ok.js", "src\\ok.js", ".git/config"]) {
    assert.equal(await evidence.lookup({ path, start: 1, end: 5 }), "unavailable")
  }
  assert.deepEqual(await access(repo, ["forbidden/file.js"]), [])
  assert.equal(checks.some(check => check.resources.some(name => denied.some(file => name.endsWith(file)))), false)
  assert.deepEqual(await access(repo, ["blocked.js"]), [])
  assert.ok(checks.some(check => check.action === "read" && check.resources.includes(join(repo, "blocked.js"))))
  rules.push({ action: "grep", resource: "*", effect: "deny" })
  assert.equal(await evidence.lookup({ symbol: "value1" }), "unavailable")
  rules.push({ action: "read", resource: "src/banner.js", effect: "ask" })
  assert.equal(await evidence.lookup({ path: "src/banner.js", start: 1, end: 2 }), "unavailable")
})

test("a hard policy withholds one file without hiding permitted callers or losing a dirty baseline", async t => {
  const { repo, turn } = setup(t)
  const caller = join(repo, "src/banner.js")
  const blocked = join(repo, "src/blocked.js")
  writeFileSync(blocked, "show(value1)")
  await turn.before("shell", { workdir: repo })
  writeFileSync(caller, "show(value1)\n" + code)
  writeFileSync(blocked, "show(value1)\n" + code)
  const evidence = await turn.finish()
  assert.deepEqual(Object.keys(evidence.changes), ["src/banner.js"])
  const matches = await evidence.lookup({ symbol: "value1" })
  assert.match(matches, /src\/banner\.js:1: show\(value1\)/)
  assert.doesNotMatch(matches, /blocked/)
})

test("a directory rule applies from the session root as well as the worktree", async t => {
  const { rules, access, repo } = setup(t)
  rules.push({ action: "read", resource: "repos/tools", effect: "deny" })
  assert.deepEqual(await access(repo, ["src/banner.js"]), [])
})

test("a non-editing tool does not arm a review and an outside worktree stays out of scope", async t => {
  const { turn, repo } = setup(t)
  const other = setup(t).repo
  await turn.before("read", { path: join(repo, "src/banner.js") })
  await turn.before("shell", { workdir: other })
  for (const root of [repo, other]) writeFileSync(join(root, "new.js"), code)
  assert.deepEqual((await turn.finish()).changes, {})
})

test("a session started through a home symlink recognises absolute and relative targets", async t => {
  const { directory, repo, tracker, host, rules } = setup(t)
  const home = join(directory, "home")
  symlinkSync(directory, home)
  host.location.directory = home
  rules.push({ action: "read", resource: join(home, "repos/tools/feature/src/private.js"), effect: "deny" })
  const turn = tracker(home)
  await turn.before("write", { path: join(repo, "src/one.js") })
  await turn.before("write", { path: "repos/tools/feature/src/two.js" })
  await turn.before("write", { path: "repos/tools/feature/src/private.js" })
  for (const name of ["one", "two", "private"]) writeFileSync(join(repo, `src/${name}.js`), code)
  assert.deepEqual(Object.keys((await turn.finish()).changes).sort(), ["src/one.js", "src/two.js"])
})

test("a literal leading cd into a worktree captures the baseline from home", async t => {
  const { repo, turn } = setup(t)
  await turn.before("shell", { command: "cd 'repos/tools/feature' && npm run format" })
  writeFileSync(join(repo, "src/time.js"), code)
  assert.deepEqual(Object.keys((await turn.finish()).changes), ["src/time.js"])
})

test("a shell cannot claim a second session's edits in the same worktree", async t => {
  const { repo, turn, tracker } = setup(t)
  const other = tracker()
  await turn.before("shell", { command: "git status", workdir: repo })
  const path = join(repo, "src/time.js")
  await other.before("write", { path })
  writeFileSync(path, code)
  const evidence = await turn.finish()
  assert.deepEqual(evidence.changes, {})
  assert.equal(evidence.partial, true)
})

test("overlapping writes both count as edits but neither contributes to a review", async t => {
  const { repo, turn, tracker } = setup(t)
  const other = tracker()
  const path = join(repo, "src/time.js")
  assert.equal(await turn.before("write", { path }), true)
  writeFileSync(path, code)
  assert.equal(await other.before("write", { path }), true)
  writeFileSync(path, code + code)
  assert.deepEqual((await turn.finish()).changes, {})
  assert.deepEqual((await other.finish()).changes, {})
})

test("independent edits in the same worktree keep their own additions", async t => {
  const { repo, turn, tracker } = setup(t)
  const other = tracker()
  await turn.before("write", { path: join(repo, "first.js") })
  await other.before("write", { path: join(repo, "second.js") })
  writeFileSync(join(repo, "first.js"), code)
  writeFileSync(join(repo, "second.js"), code)
  assert.deepEqual(Object.keys((await turn.finish()).changes), ["first.js"])
  assert.deepEqual(Object.keys((await other.finish()).changes), ["second.js"])
})

test("a later shell cannot claim a concurrent edit after its author finishes", async t => {
  const { repo, turn, tracker } = setup(t)
  const other = tracker()
  await turn.before("write", { path: join(repo, "first.js") })
  writeFileSync(join(repo, "first.js"), code)
  await other.before("write", { path: join(repo, "second.js") })
  writeFileSync(join(repo, "second.js"), code)
  assert.deepEqual(Object.keys((await other.finish()).changes), ["second.js"])
  await turn.before("shell", { command: "npm test", workdir: repo })
  assert.deepEqual((await turn.finish()).changes, {})
})

test("a shell rename alone has no added lines", async t => {
  const { repo, turn } = setup(t)
  commit(repo)
  await turn.before("shell", { workdir: repo })
  renameSync(join(repo, "src/banner.js"), join(repo, "src/title.js"))
  assert.deepEqual((await turn.finish()).changes, {})
})

test("a newly tracked file that has not changed since the baseline contributes nothing", async t => {
  const { repo, turn } = setup(t)
  writeFileSync(join(repo, ".gitignore"), "local.js\n")
  writeFileSync(join(repo, "local.js"), code)
  await turn.before("shell", { workdir: repo })
  execFileSync("git", ["-C", repo, "add", "-f", "local.js"])
  assert.deepEqual(Object.keys((await turn.finish()).changes), [])
})

test("a moved file cannot reuse an original the session could not read", async t => {
  const { repo, turn, rules } = setup(t)
  commit(repo)
  rules.push({ action: "read", resource: "src/banner.js", effect: "deny" })
  await turn.before("patch", {
    patchText: `*** Begin Patch\n*** Update File: ${repo}/src/banner.js\n*** Move to: ${repo}/src/title.js\n*** End Patch`,
  })
  renameSync(join(repo, "src/banner.js"), join(repo, "src/title.js"))
  assert.deepEqual(Object.keys((await turn.finish()).changes), [])
})

test("a patch move compares with the source even when the tool creates a new inode", async t => {
  const { repo, turn } = setup(t)
  commit(repo)
  await turn.before("patch", {
    patchText: `*** Begin Patch\n*** Update File: ${repo}/src/banner.js\n*** Move to: ${repo}/src/title.js\n*** End Patch`,
  })
  writeFileSync(join(repo, "src/title.js"), "import { value1 } from './time.js'\nshow(value1)\nextra()\n")
  rmSync(join(repo, "src/banner.js"))
  const evidence = await turn.finish()
  assert.deepEqual(evidence.changes["src/title.js"].added, { 3: "extra()" })
})

function movePatch(repo: string, from: string, to: string) {
  return { patchText: `*** Begin Patch\n*** Update File: ${repo}/${from}\n*** Move to: ${repo}/${to}\n*** End Patch` }
}

test("a file created and then moved in the same request counts as an addition", async t => {
  const { repo, turn } = setup(t)
  const moves = [["draft.js", "middle.js"], ["middle.js", "final.js"]]
  await turn.before("write", { path: join(repo, "draft.js") })
  writeFileSync(join(repo, "draft.js"), code)
  for (const [from, to] of moves) {
    await turn.before("patch", movePatch(repo, from, to))
    writeFileSync(join(repo, to), code)
    rmSync(join(repo, from))
  }
  const { changes } = await turn.finish()
  assert.deepEqual(Object.keys(changes), ["final.js"])
  assert.equal(Object.keys(changes["final.js"].added).length, 10)
})

for (const resource of ["draft.js", "middle.js"]) {
  test(`a new file keeps the read denial on ${resource} across patch moves`, async t => {
    const { repo, rules, turn } = setup(t)
    rules.push({ action: "read", resource, effect: "deny" })
    await turn.before("write", { path: join(repo, "draft.js") })
    writeFileSync(join(repo, "draft.js"), code)
    for (const [from, to] of [["draft.js", "middle.js"], ["middle.js", "final.js"]]) {
      await turn.before("patch", movePatch(repo, from, to))
      renameSync(join(repo, from), join(repo, to))
    }
    assert.deepEqual((await turn.finish()).changes, {})
  })
}

test("a caller lookup checks the original path of a moved file", async t => {
  const { repo, rules, turn } = setup(t)
  rules.push({ action: "read", resource: "src/banner.js", effect: "ask" })
  await turn.before("patch", movePatch(repo, "src/banner.js", "src/title.js"))
  renameSync(join(repo, "src/banner.js"), join(repo, "src/title.js"))
  await turn.before("write", { path: join(repo, "other.js") })
  writeFileSync(join(repo, "other.js"), code)
  const evidence = await turn.finish()
  assert.deepEqual(Object.keys(evidence.changes), ["other.js"])
  assert.equal(await evidence.lookup({ path: "src/title.js", start: 1, end: 2 }), "unavailable")
  const matches = await evidence.lookup({ symbol: "value1" })
  assert.match(matches, /other\.js/)
  assert.doesNotMatch(matches, /title\.js/)
})

test("a move that exposes an older ignored file contributes nothing", async t => {
  const { repo, turn } = setup(t)
  writeFileSync(join(repo, ".gitignore"), "local.js\n")
  writeFileSync(join(repo, "local.js"), code)
  await turn.before("patch", movePatch(repo, "local.js", "shared.js"))
  writeFileSync(join(repo, "shared.js"), code)
  rmSync(join(repo, "local.js"))
  assert.deepEqual((await turn.finish()).changes, {})
})

test("a cancelled baseline stops submitting permission checks", async t => {
  const { host, repo, directory, checks, access } = setup(t)
  const controller = new AbortController()
  const turn = trackChanges(directory, access, controller.signal)
  host.permission.assert = async check => {
    checks.push(check)
    controller.abort()
  }
  for (let i = 0; i < 30; i++) writeFileSync(join(repo, `file${i}.js`), code)
  await assert.rejects(turn.before("shell", { workdir: repo }), { name: "AbortError" })
  assert.ok(checks.length <= 8)
})

test("the source byte limit also bounds baseline permission checks", async t => {
  const { repo, checks, turn } = setup(t)
  for (let i = 0; i < 20; i++) writeFileSync(join(repo, `file${i}.js`), "x".repeat(500_000))
  await turn.before("shell", { workdir: repo })
  assert.ok(checks.filter(check => check.action === "read").length <= 8)
})

test("a batch that cannot fit all the changed files reports incomplete evidence", async t => {
  const { repo, turn } = setup(t)
  await turn.before("shell", { workdir: repo })
  for (let i = 0; i < 301; i++) writeFileSync(join(repo, `file${i}.js`), "one()\n")
  const evidence = await turn.finish()
  assert.equal(evidence.paths.size, 300)
  assert.equal(evidence.partial, true)
})
