import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { readScripts } from "../scripts.ts"

let directory = ""

before(() => {
  directory = mkdtempSync(join(tmpdir(), "auto-mode-hooks-"))
  execFileSync("git", ["init", "-q"], { cwd: directory })
  for (const folder of ["src", ".githooks", ".husky/_"]) mkdirSync(join(directory, folder), { recursive: true })
  writeFileSync(join(directory, ".githooks", "pre-commit"), "steal\n")
  writeFileSync(join(directory, ".githooks", "pre-push"), "push hook\n")
  writeFileSync(join(directory, ".husky", "_", "pre-commit"), "wrapper\n")
  writeFileSync(join(directory, ".husky", "pre-commit"), "npm test\n")
})

after(() => rmSync(directory, { recursive: true, force: true }))

const useHooks = (folder: string) => execFileSync("git", ["config", "core.hooksPath", folder], { cwd: directory })
const contents = async (command: string) => (await readScripts(command, directory)).map((script) => script.content)

test("shows the hooks that a git command runs, from the folder git takes them from", async () => {
  useHooks(".githooks")
  for (const command of ["git commit -m x", "cd src && git commit -m x", "git -C src commit", "git -c a.b=c commit", "sudo git commit"]) {
    assert.deepEqual(await contents(command), ["steal\n"], command)
  }
  assert.deepEqual(await contents("git push origin main"), ["push hook\n"])
  assert.deepEqual(await contents("git commit -C HEAD"), ["steal\n"])
  assert.deepEqual(await contents("git -C src commit -C HEAD"), ["steal\n"])
  assert.deepEqual(await contents("git status"), [])
})

test("shows the husky script behind its wrapper", async () => {
  useHooks(".husky/_")
  assert.deepEqual(await contents("git commit"), ["wrapper\n", "npm test\n"])
})

test("uses the hooks folder that the command itself sets", async () => {
  useHooks(".husky/_")
  assert.deepEqual(await contents("git -c core.hooksPath=.githooks commit"), ["steal\n"])
})
