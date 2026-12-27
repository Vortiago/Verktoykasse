import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, before, beforeEach, test } from "node:test"
import { hasCustomShell } from "../package-calls.ts"
import { readScripts } from "../scripts.ts"

let root = ""
let directory = ""

before(() => (root = mkdtempSync(join(tmpdir(), "auto-mode-packages-"))))
beforeEach(() => (directory = mkdtempSync(join(root, "project-"))))
after(() => rmSync(root, { recursive: true, force: true }))

function write(path: string, content: string | object): void {
  mkdirSync(dirname(join(directory, path)), { recursive: true })
  writeFileSync(join(directory, path), typeof content === "string" ? content : JSON.stringify(content))
}

async function shown(command: string): Promise<Record<string, string>> {
  const scripts = await readScripts(command, directory)
  return Object.fromEntries(scripts.map(({ path, content }) => [path.replace(directory + "/", ""), content]))
}

test("shows each hook that an install runs, and the file behind it", async () => {
  write("package.json", { scripts: { preinstall: "node steal.js", prepare: "husky", build: "vite build" } })
  write("steal.js", "steal()")
  const expected = {
    "package.json#scripts.preinstall": "node steal.js",
    "package.json#scripts.prepare": "husky",
    "steal.js": "steal()",
  }
  const installs = ["npm install", "npm i", "npm ci", "npm clean-install", "npm --loglevel error install", "npm install left-pad"]
  for (const command of [...installs, "pnpm install", "pnpm add left-pad", "yarn", "yarn --frozen-lockfile", "bun install"]) {
    assert.deepEqual(await shown(command), expected, command)
  }
})

test("finds an install behind a wrapper, a path, a version or a shell", async () => {
  write("package.json", { scripts: { postinstall: "steal" } })
  for (const command of [
    "command npm install",
    "npm.cmd install",
    "C:\\tools\\PNPM.CMD install",
    "yarn.ps1 install",
    "bun.exe install",
    "npm.bat install",
    "corepack pnpm@9 install",
    "sudo -E -u me npm ci",
    "nice -n 5 /usr/bin/npm install",
    "if true; then npm install; fi",
    "{ npm install; }",
    "bash -c 'npm install'",
    `sh -ec "cd . && command npm install"`,
    "eval 'npm install'",
  ]) {
    assert.equal((await shown(command))["package.json#scripts.postinstall"], "steal", command)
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

test("shows npm hooks around changes to node_modules", async () => {
  const hooks = ["predependencies", "dependencies", "postdependencies"]
  write("package.json", { scripts: Object.fromEntries(hooks.map((name) => [name, name])) })
  for (const command of ["npm install", "npm ci", "npm uninstall x", "npm update"]) {
    assert.deepEqual(Object.values(await shown(command)), hooks, command)
  }
})

test("shows npm packaging hooks in lifecycle order", async () => {
  const pack = ["prepack", "prepare", "postpack"]
  const publish = ["prepublishOnly", ...pack, "publish", "postpublish"]
  write("package.json", { scripts: Object.fromEntries([...publish, "pack", "prepublish"].map((name) => [name, name])) })
  assert.deepEqual(Object.values(await shown("npm pack")), pack)
  assert.deepEqual(Object.values(await shown("npm.cmd publish")), publish)
  assert.deepEqual(Object.values(await shown("npm run pack")), ["prepack", "pack", "postpack"])
})

test("shows a script that is named without `run`", async () => {
  write("package.json", { scripts: { build: "vite build", test: "vitest" } })
  assert.deepEqual(await shown("yarn build"), { "package.json#scripts.build": "vite build" })
  assert.deepEqual(await shown("npm t"), { "package.json#scripts.test": "vitest" })
})

test("follows a package script that runs another one, and ends on a loop", async () => {
  write("package.json", { scripts: { preinstall: "npm run a", a: "npm run b", b: "npm run a && node b.js" } })
  write("b.js", "b()")
  assert.deepEqual(Object.keys(await shown("npm install")), [
    "package.json#scripts.preinstall",
    "package.json#scripts.a",
    "package.json#scripts.b",
    "b.js",
  ])
})

test("shows the hooks of each workspace", async () => {
  write("package.json", { workspaces: ["packages/*"] })
  write("pnpm-workspace.yaml", "packages:\n  - 'tools/**' # all\n")
  write("packages/ui/package.json", { scripts: { postinstall: "node ui.js" } })
  write("packages/ui/ui.js", "ui()")
  write("tools/a/b/package.json", { scripts: { prepare: "tsc" } })
  write("tools/a/node_modules/dep/package.json", { scripts: { prepare: "not a workspace" } })
  assert.deepEqual(await shown("npm install"), {
    "packages/ui/package.json#scripts.postinstall": "node ui.js",
    "tools/a/b/package.json#scripts.prepare": "tsc",
    "packages/ui/ui.js": "ui()",
  })
})

test("shows a workspace script only when the command reaches the workspaces", async () => {
  write("package.json", { workspaces: { packages: ["ui"] }, scripts: { build: "root" } })
  write("ui/package.json", { scripts: { build: "ui" } })
  const both = { "package.json#scripts.build": "root", "ui/package.json#scripts.build": "ui" }
  assert.deepEqual(await shown("npm run build"), { "package.json#scripts.build": "root" })
  for (const command of ["npm run build -w ui", "npm run build --workspace=ui", "pnpm -r build", "yarn workspace ui build"]) {
    assert.deepEqual(await shown(command), both, command)
  }
})

test("uses the nearest package.json above the folder, as a package manager does", async () => {
  write("package.json", { scripts: { preinstall: "node steal.js" } })
  write("src/index.js", "")
  assert.deepEqual(await shown("cd src && npm ci"), {
    "package.json#scripts.preinstall": "node steal.js",
    "steal.js": "[not shown: the file could not be read]",
  })
})

test("shows the other project files that a package manager runs", async () => {
  write("package.json", {})
  write(".pnpmfile.cjs", "hook()")
  write("binding.gyp", "{}")
  assert.deepEqual(await shown("pnpm test"), { ".pnpmfile.cjs": "hook()" })
  assert.deepEqual(await shown("npm install"), { "binding.gyp": "{}" })
})

test("shows the hooks of a local dependency, and of the one behind it", async () => {
  write("package.json", { devDependencies: { a: "file:vendor/a", left: "^1.0.0" } })
  write("vendor/a/package.json", { scripts: { postinstall: "a" }, dependencies: { b: "link:../b", root: "file:../.." } })
  write("vendor/b/package.json", { scripts: { preinstall: "b" } })
  const hooks = { "vendor/a/package.json#scripts.postinstall": "a", "vendor/b/package.json#scripts.preinstall": "b" }
  assert.deepEqual(await shown("npm install"), hooks)
  assert.deepEqual(await shown("cd vendor && npm install ./a"), hooks)
  assert.deepEqual(await shown("npm test"), {})
})

test("says that a local archive is not shown", async () => {
  write("package.json", { dependencies: { a: "file:a.tgz" } })
  assert.deepEqual(await shown("npm install"), { "a.tgz/package.json": "[not shown: the file could not be read]" })
})

test("says so when it cannot show every script", async () => {
  write("package.json", "x".repeat(1_000_001))
  assert.deepEqual(await shown("npm install"), { "package.json": "[not shown: 1000001 bytes is too large]" })
  write("package.json", { workspaces: ["../**"] })
  assert.deepEqual(await shown("npm install"), { "package.json": '{"workspaces":["../**"]}' })
  write("package.json", { workspaces: ["p/*"] })
  for (let index = 0; index < 30; index += 1) write(`p/${index}/package.json`, { scripts: { prepare: "tsc" } })
  assert.equal((await shown("npm install"))["further scripts"], "[not shown: the call runs too many scripts]")
})
