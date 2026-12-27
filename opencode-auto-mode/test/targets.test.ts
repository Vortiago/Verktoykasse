import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { needsReview } from "../scope.ts"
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

async function isReviewed(action: string, resources: string[], input: unknown): Promise<boolean> {
  return needsReview({ effect: "allow", action, resources }, await targetsOf({ action, resources }, input, project))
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
  for (const command of ["cat src/a.ts", "cat a-link.ts", "ls src/*.ts", "grep -rn API src", "rg API src", "git commit -m 'fix: x/y'"]) {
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
})

test("reviews a shell or a grep call whose input is unknown", async () => {
  assert.equal(await isReviewed("shell", ["cat src/a.ts"], undefined), true)
  assert.equal(await isReviewed("grep", ["TODO"], undefined), true)
})
