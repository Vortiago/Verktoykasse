import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { readScripts, scriptTargets } from "../scripts.ts"

let directory = ""

before(() => {
  directory = mkdtempSync(join(tmpdir(), "auto-mode-scripts-"))
  mkdirSync(join(directory, "sub"))
  writeFileSync(join(directory, "run.py"), "print('hello')\n")
  writeFileSync(join(directory, "sub", "deploy.sh"), "echo deploy\n")
  writeFileSync(join(directory, ".env"), "KEY=secret\n")
  writeFileSync(join(directory, "Makefile"), "ship:\n\techo ship\n")
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({ scripts: { prebuild: "echo pre", build: "node build.mjs", test: "node --test" } }),
  )
  writeFileSync(join(directory, "build.mjs"), "console.log('build')\n")
})

after(() => rmSync(directory, { recursive: true, force: true }))

test("finds the script each kind of command runs", () => {
  assert.deepEqual(scriptTargets("python3 -u tools/gen.py --out x"), { files: ["tools/gen.py"], packageScripts: [], make: false })
  assert.deepEqual(scriptTargets("bash deploy").files, ["deploy"])
  assert.deepEqual(scriptTargets("./run.sh now").files, ["./run.sh"])
  assert.deepEqual(scriptTargets("FOO=1 node 'a b.mjs'").files, ["a b.mjs"])
  assert.deepEqual(scriptTargets("cd sub && ./deploy.sh").files, ["sub/deploy.sh"])
  assert.deepEqual(scriptTargets("uv run python x.py").files, ["x.py"])
  assert.deepEqual(scriptTargets("npm run build").packageScripts, ["build"])
  assert.deepEqual(scriptTargets("npm test").packageScripts, ["test"])
  assert.equal(scriptTargets("make ship").make, true)
})

test("does not take inline code or a plain argument for a script", () => {
  assert.deepEqual(scriptTargets("python -c 'print(1)' x.py").files, [])
  assert.deepEqual(scriptTargets("git add tools/gen.py").files, [])
})

test("reads the script a command runs", async () => {
  assert.deepEqual(await readScripts("python run.py", directory), [
    { path: join(directory, "run.py"), content: "print('hello')\n" },
  ])
})

test("follows a package script, its hooks and the file it runs", async () => {
  const scripts = await readScripts("npm run build", directory)
  assert.deepEqual(scripts.map((script) => script.path), [
    "package.json#scripts.prebuild",
    "package.json#scripts.build",
    join(directory, "build.mjs"),
  ])
})

test("reads the Makefile for make", async () => {
  const [makefile] = await readScripts("make ship", directory)
  assert.match(makefile?.content ?? "", /echo ship/)
})

test("says so when a script cannot be shown", async () => {
  const [missing] = await readScripts("python nope.py", directory)
  assert.equal(missing?.content, "[not shown: the file could not be read]")
  const [secret] = await readScripts("bash .env", directory)
  assert.equal(secret?.content, "[not shown: the name marks it as a secret]")
})
