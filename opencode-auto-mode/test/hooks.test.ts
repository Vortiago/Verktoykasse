import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { checkHooks, hasCustomShell, installManifests } from "../hooks.ts"
import { installConcern } from "../install-hooks.ts"

const directory = mkdtempSync(join(tmpdir(), "auto-mode-packages-"))
after(() => rmSync(directory, { recursive: true, force: true }))

function write(path: string, text: string): void {
  mkdirSync(dirname(join(directory, path)), { recursive: true })
  writeFileSync(join(directory, path), text)
}

test("installs and packaging always need review, including through wrappers and shims", async () => {
  for (const command of [
    "npm install", "npm i", "npm ci", "npm clean-install", "npm --loglevel error install", "npm install left-pad",
    "pnpm install", "pnpm add left-pad", "yarn", "yarn --frozen-lockfile", "bun install", "npm pack", "npm publish",
    "npm uninstall x", "npm update", "command npm install", "npm.cmd install", "C:\\tools\\PNPM.CMD install",
    "yarn.ps1 install", "bun.exe install", "npm.bat install", "corepack pnpm@9 install", "sudo -E -u me npm ci",
    "nice -n 5 /usr/bin/npm install", "if true; then npm install; fi", "{ npm install; }", "bash -c 'npm install'",
    `sh -ec "cd . && command npm install"`, "eval 'npm install'",
  ]) {
    assert.equal((await checkHooks(command, directory)).route, "review", command)
  }
  assert.equal((await checkHooks("npm test", directory)).route, "run")
})

test("a folder option does not turn an implicit Yarn install into a named command", async () => {
  for (const command of ["yarn --cwd workspace", "yarn --cwd=workspace --frozen-lockfile"]) {
    assert.equal((await checkHooks(command, directory)).route, "review", command)
  }
})

test("npm install checks use the command folder and apply only to installs with scripts enabled", () => {
  for (const command of [
    "npm ci", "command npm i", "npm.cmd clean-install", "npm --loglevel error install", "npm ci --ignore-scripts=false",
    "npm ci --ignore-scripts --no-ignore-scripts", "npm ci -- --ignore-scripts", "npm ci # --ignore-scripts",
  ]) {
    assert.deepEqual(installManifests(command, directory), ["package.json"], command)
  }
  for (const command of [
    "npm ci --ignore-scripts", "npm i --ignore-scripts=true", "npm run install", "npm test -- ci", "npm pack",
    "npm run build", "npm view install", "npm ls ci", "echo npm ci", "pnpm install",
  ]) {
    assert.equal(installManifests(command, directory), undefined, command)
  }
  const command = "cd shop && npm ci && npm --prefix ui install && npm --prefix docs i --ignore-scripts"
  assert.deepEqual(installManifests(command, directory, "src"), ["src/shop/package.json", "src/shop/ui/package.json"])
})

const manifest = "app/package.json"
const file = (path: string, result: string) => ({ request: { tool: "read_file" as const, path }, result })
const prepare = (command: string) => file(manifest, JSON.stringify({ scripts: { prepare: command } }))

test("a local Node install hook needs the matching complete script", () => {
  const script = file("app/tools/build.js", "build()")
  const hook = prepare("node --require dotenv/config tools/build.js")
  assert.ok(installConcern([manifest], [hook]))
  assert.ok(installConcern([manifest], [hook, file("app/tools/build.js", "[123 characters omitted]")]))
  assert.equal(installConcern([manifest], [hook, script]), undefined)
  assert.ok(installConcern([manifest], [prepare("node /tools/build.js"), script]))
})

test("a Node install hook needs both the local preload and the entry point", () => {
  const preload = file("app/register.js", "register()")
  const entry = file("app/build.js", "build()")
  for (const option of [
    "--require ./register.js", "-r ./register.js", "--require=./register.js",
    "--import ./register.js", "--import=./register.js",
  ]) {
    const hook = prepare(`node ${option} ./build.js`)
    assert.ok(installConcern([manifest], [hook, preload]), option)
    assert.ok(installConcern([manifest], [hook, entry]), option)
    assert.equal(installConcern([manifest], [hook, preload, entry]), undefined, option)
  }
  const absolute = prepare("node --require /register.js ./build.js")
  assert.ok(installConcern([manifest], [absolute, preload, entry]))
})

test("a Node preload needs a literal local script name for a separate lookup", () => {
  const entry = file("app/build.js", "build()")
  for (const name of ["tools/register.js", "./register"]) {
    const hook = prepare(`node --require ${name} build.js`)
    assert.ok(installConcern([manifest], [hook]), name)
    assert.equal(installConcern([manifest], [hook, entry]), undefined, name)
  }
})

test("arguments after the Node entry point do not require more lookups", () => {
  const entry = prepare("node build.js --require ./input.js")
  assert.equal(installConcern([manifest], [entry, file("app/build.js", "build()")]), undefined)
  const extensionless = prepare("node ./build --require=./input.js")
  assert.equal(installConcern([manifest], [extensionless]), undefined)
})

test("an option value before the Node entry point does not hide the script", () => {
  const hook = prepare("node --conditions development build.js")
  assert.ok(installConcern([manifest], [hook]))
  assert.equal(installConcern([manifest], [hook, file("app/build.js", "build()")]), undefined)
})

test("a script named pack or publish still follows its own permission rule", async () => {
  for (const command of ["npm run pack", "npm run-script publish", "npm --prefix workspace run publish"]) {
    assert.equal((await checkHooks(command, directory)).route, "run", command)
  }
})

test("checks npm settings outside the project for a custom shell", async () => {
  const home = join(directory, "home")
  const project = join(directory, "workspace")
  for (const [path, env] of [
    ["home/.npmrc", { HOME: home }],
    ["custom", { npm_config_userconfig: join(directory, "custom") }],
    ["global", { NPM_CONFIG_GLOBALCONFIG: join(directory, "global") }],
    ["prefix/etc/npmrc", { NPM_CONFIG_PREFIX: join(directory, "prefix") }],
  ] as const) {
    write(path, "script-shell=./custom.sh\n")
    assert.equal(await hasCustomShell(project, env), true, path)
    rmSync(join(directory, path))
  }
})

test("checks the settings where the command runs even when an earlier command requires review", async () => {
  write("app/.npmrc", "script-shell=./custom.sh\n")
  for (const command of [
    "cd app && npm run build", "npm --prefix app run build", "npm run build --prefix=app", "pnpm -C app run build",
    "npm ci && npm --prefix app test", "npm --script-shell=./custom.sh test",
  ]) {
    assert.equal((await checkHooks(command, directory)).route, "ask", command)
  }
})
