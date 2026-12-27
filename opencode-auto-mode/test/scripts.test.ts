import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
  mkdirSync(join(directory, "app"))
  writeFileSync(join(directory, "app", "package.json"), JSON.stringify({ scripts: { build: "node app-build.mjs" } }))
  writeFileSync(join(directory, "app", "app-build.mjs"), "console.log('app build')\n")
  writeFileSync(join(directory, "app", "Makefile"), "ship:\n\techo app ship\n")
  symlinkSync(join(directory, ".env"), join(directory, "innocent.sh"))
})

after(() => rmSync(directory, { recursive: true, force: true }))

test("finds the script each kind of command runs", () => {
  assert.deepEqual(scriptTargets("python3 -u tools/gen.py --out x"), { files: ["tools/gen.py"], packageCalls: [], gitCalls: [] })
  assert.deepEqual(scriptTargets("bash deploy").files, ["deploy"])
  assert.deepEqual(scriptTargets("./run.sh now").files, ["run.sh"])
  assert.deepEqual(scriptTargets("FOO=1 node 'a b.mjs'").files, ["a b.mjs"])
  assert.deepEqual(scriptTargets(`node to"ol"s/'a b'.mjs`).files, ["tools/a b.mjs"])
  assert.deepEqual(scriptTargets("cd sub && ./deploy.sh").files, ["sub/deploy.sh"])
  assert.deepEqual(scriptTargets("uv run python x.py").files, ["x.py"])
  assert.deepEqual(scriptTargets("make ship").files, ["Makefile"])
})

test("reads the script when the interpreter has a path or version", async () => {
  for (const python of [".venv/bin/python3", "/usr/bin/python3.12", "C:\\Tools\\Python3.EXE"]) {
    assert.deepEqual(await readScripts(`${python} -X dev run.py`, directory), [
      { path: join(directory, "run.py"), content: "print('hello')\n" },
    ])
  }
  assert.deepEqual(scriptTargets("/usr/bin/node --conditions dev -r ./hook.js app.js").files, ["hook.js", "app.js"])
  assert.deepEqual(scriptTargets("/bin/bash -c 'python run.py'").files, ["run.py"])
  assert.deepEqual(scriptTargets(". deploy.sh").files, ["deploy.sh"])
})

test("does not take the value of an option for the script, and shows code that an option loads", () => {
  assert.deepEqual(scriptTargets("python3 -W ignore -X dev tools/report.py").files, ["tools/report.py"])
  assert.deepEqual(scriptTargets("bash -o pipefail run.sh").files, ["run.sh"])
  assert.deepEqual(scriptTargets("php -d memory_limit=1G x.php").files, ["x.php"])
  assert.deepEqual(scriptTargets("node --conditions dev -r ./hook.js app.js").files, ["hook.js", "app.js"])
  assert.deepEqual(scriptTargets("node --import=./hook.mjs app.js").files, ["hook.mjs", "app.js"])
  assert.deepEqual(scriptTargets("node -r dotenv app.js").files, ["app.js"])
})

test("follows each way a command changes folder", () => {
  assert.deepEqual(scriptTargets("cd a && cd /b && ./x.sh").files, ["/b/x.sh"])
  assert.deepEqual(scriptTargets("(cd app && ./x.sh)").files, ["app/x.sh"])
  assert.deepEqual(scriptTargets("(cd app && ./x.sh) && ./y.sh").files, ["app/x.sh", "y.sh"])
  assert.deepEqual(scriptTargets("cd app && bash -c 'cd sub && command ./x.sh'").files, ["app/sub/x.sh"])
  assert.deepEqual(scriptTargets("make -C app ship").files, ["app/Makefile"])
  for (const command of ["cd app && npm run build", "npm --prefix app run build", "npm run build --prefix=app", "pnpm -C app run build"]) {
    const [call] = scriptTargets(command).packageCalls
    assert.equal(call?.folder, "app", command)
    assert.ok(call?.scriptNames.includes("build"), command)
  }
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

test("reads each explicit makefile in the final working directory", async () => {
  writeFileSync(join(directory, "app", "ci.mk"), "test:\n\techo ci\n")
  for (const option of ["-f ci.mk", "-fci.mk", "--file=ci.mk", "--makefile ci.mk"]) {
    const scripts = await readScripts(`make ${option} -C app test`, directory)
    assert.deepEqual(scripts, [{ path: join(directory, "app/ci.mk"), content: "test:\n\techo ci\n" }])
  }
  assert.deepEqual(scriptTargets("cd src && make -C a -Cb -f x.mk --makefile=y.mk").files, [
    "src/a/b/x.mk", "src/a/b/y.mk",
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

test("reads the package script and the Makefile of the folder the command changes to", async () => {
  const scripts = await readScripts("cd app && npm run build && make ship", directory)
  assert.deepEqual(scripts, [
    { path: "app/package.json#scripts.build", content: "node app-build.mjs" },
    { path: join(directory, "app", "Makefile"), content: "ship:\n\techo app ship\n" },
    { path: join(directory, "app", "app-build.mjs"), content: "console.log('app build')\n" },
  ])
})

test("does not wait on a pipe that nobody writes to", { timeout: 2_000, skip: process.platform === "win32" }, async () => {
  execFileSync("mkfifo", [join(directory, "pipe.py")])
  const [pipe] = await readScripts("python pipe.py", directory)
  assert.equal(pipe?.content, "[not shown: it is not a regular file]")
})

test("does not show a secret behind a link with a harmless name", async () => {
  const [link] = await readScripts("bash innocent.sh", directory)
  assert.equal(link?.content, "[not shown: the name marks it as a secret]")
})
