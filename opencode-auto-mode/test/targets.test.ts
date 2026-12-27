import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { routeOf } from "../scope.ts"
import { targetsOf } from "../targets.ts"

let root = ""
let project = ""

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "auto-mode-targets-")))
  project = join(root, "project")
  for (const folder of ["src", "certs", "node_modules/dep", ".git/hooks"]) mkdirSync(join(project, folder), { recursive: true })
  mkdirSync(join(root, "outside"))
  writeFileSync(join(project, ".env"), "API_TOKEN=abc\n")
  writeFileSync(join(project, "certs", "server.pem"), "PRIVATE\n")
  writeFileSync(join(project, "node_modules", "dep", "test.pem"), "PRIVATE\n")
  writeFileSync(join(project, "src", "a.ts"), "export const a = 1\n")
  symlinkSync("../.env", join(project, "src", "public.txt"))
  symlinkSync("certs", join(project, "docs"))
  symlinkSync("src/a.ts", join(project, "a-link.ts"))
  symlinkSync(join(root, "outside", "new-file"), join(project, "dangling.txt"))
  symlinkSync(".git/hooks", join(project, "tools"))
})

after(() => rmSync(root, { recursive: true, force: true }))

function needsReview(action: string, resources: string[], targets: string[] | null): boolean {
  return routeOf({ effect: "allow", action, resources }, { targets, rules: [], classifyAllShell: false }) === "review"
}

async function isReviewed(action: string, resources: string[], input: unknown): Promise<boolean> {
  return needsReview(action, resources, await targetsOf({ action, resources }, input, project))
}
const shell = (command: string, workdir?: string) => isReviewed("shell", [command.replace(/^cd \S+ && /, "")], { command, workdir })
const grep = (input: { pattern: string; path?: string; include?: string }) => isReviewed("grep", [input.pattern], input)

test("reviews a shell read that reaches a secret under another name", async () => {
  for (const command of [
    "cat src/public.txt",
    "cd src && cat public.txt",
    'cat src/pub"lic".txt',
    'cat .e"nv"',
    "head src/*.txt",
    "cat docs/server.pem",
    "grep -r PRIVATE .",
    "grep -rn PRIVATE",
    "rg PRIVATE",
    "rg --hidden API src/..",
  ]) {
    assert.equal(await shell(command), true, command)
  }
  assert.equal(await shell("cat public.txt", "src"), true)
})

test("skips a shell read of ordinary files", async () => {
  for (const command of ["cat src/a.ts", "cat a-link.ts", "ls src/*.ts", "grep -rn API src", "rg API src"]) {
    assert.equal(await shell(command), false, command)
  }
})

test("reviews a grep that can return a line of a secret file", async () => {
  assert.equal(await grep({ pattern: "x", path: ".env" }), true)
  assert.equal(await grep({ pattern: "x", path: "src/public.txt" }), true)
  assert.equal(await grep({ pattern: "private", path: "docs" }), true, "a linked folder")
  assert.equal(await grep({ pattern: "api_token" }), true)
  assert.equal(await grep({ pattern: "zzz|private" }), true)
  assert.equal(await grep({ pattern: "^A.*=" }), true)
  assert.equal(await grep({ pattern: ".", include: ".env" }), true)
})

test("skips a grep that cannot return a secret", async () => {
  assert.equal(await grep({ pattern: "TODO|FIXME" }), false)
  assert.equal(await grep({ pattern: "function \\w+\\(", include: "*.ts" }), false)
  assert.equal(await grep({ pattern: "function \\w+\\(", include: "**/*.{ts,tsx}" }), false)
  assert.equal(await grep({ pattern: "a.*b", path: "src" }), false)
})

test("reviews a read or an edit through a link to a secret, a protected or an outside file", async () => {
  assert.equal(await isReviewed("read", ["src/public.txt"], undefined), true)
  assert.equal(await isReviewed("read", ["a-link.ts"], undefined), false)
  assert.equal(await isReviewed("edit", ["src/public.txt"], undefined), true)
  assert.equal(await isReviewed("edit", ["dangling.txt"], undefined), true)
  assert.equal(await isReviewed("edit", ["tools/pre-commit"], undefined), true)
  assert.equal(await isReviewed("edit", ["a-link.ts"], undefined), false)
  assert.equal(await isReviewed("edit", ["src/new/b.ts"], undefined), false)
  assert.equal(await isReviewed("edit", [join(project, "src/a.ts")], undefined), false)
  assert.equal(await isReviewed("edit", [join(project, "tools/pre-commit")], undefined), true)
})

test("reviews a shell or a grep call whose input is unknown", async () => {
  assert.equal(await isReviewed("shell", ["cat src/a.ts"], undefined), true)
  assert.equal(await isReviewed("grep", ["TODO"], undefined), true)
})

test("reviews a recursive search that follows a link to a secret", async () => {
  mkdirSync(join(root, "outside", ".ssh"))
  writeFileSync(join(root, "outside", ".ssh", "config"), "PRIVATE\n")
  mkdirSync(join(project, "linked"))
  symlinkSync(join(root, "outside", ".ssh"), join(project, "linked", "notes"))
  symlinkSync("..", join(project, "linked", "loop"))
  for (const command of ["grep -R . linked/notes", "grep -Rn PRIVATE linked", "rg --follow PRIVATE linked", "rg -L PRIVATE linked"]) {
    assert.equal(await shell(command), true, command)
  }
  rmSync(join(project, "linked", "loop"))
  assert.equal(await shell("grep -rn PRIVATE linked"), false)
})

test("reviews a git command that prints a secret file, and shows the ones a commit holds", async () => {
  const repo = join(root, "repo")
  mkdirSync(join(repo, "src"), { recursive: true })
  const settings = ["-c", "user.name=t", "-c", "user.email=t@t"]
  const git = (...args: string[]) => execFileSync("git", [...settings, ...args], { cwd: repo })
  const reached = (command: string) => targetsOf({ action: "shell", resources: [command] }, { command }, repo)
  const isGitReviewed = async (command: string) =>
    needsReview("shell", [command], await reached(command))
  git("init", "-q")
  writeFileSync(join(repo, "src", "a.ts"), "1\n")
  git("add", ".")
  // `--no-verify`, because a hook in the developer's own config can reject the message.
  git("commit", "--no-verify", "-qm", "feat: a")
  for (const command of ["git diff", "git diff HEAD", "git show", "git show --stat HEAD", "git log -p", "git diff --cached -- src"]) {
    assert.equal(await isGitReviewed(command), false, command)
  }
  writeFileSync(join(repo, ".env"), "KEY=1\n")
  git("add", ".env")
  assert.equal(await isGitReviewed("git diff --cached"), true)
  assert.ok((await reached("cd src && git commit -m x"))?.includes(".env"))
  git("commit", "--no-verify", "-qm", "feat: b")
  writeFileSync(join(repo, ".env"), "KEY=2\n")
  for (const command of ["git commit -am x", "git commit --all", "git commit .env -m x"]) {
    assert.ok((await reached(command))?.includes(".env"), command)
  }
  assert.equal(await isGitReviewed("git show"), true)
  assert.equal(await isGitReviewed("git log -p -2"), true)
  assert.equal(await isGitReviewed("git log --oneline"), false)
  git("add", ".env")
  writeFileSync(join(repo, ".env"), "KEY=1\n")
  assert.ok((await reached("git commit -m staged"))?.includes(".env"))
})
