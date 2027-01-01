// Exercise the same read_file and list_files calls that Full can make. No fixture program runs.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { linkSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { inspector } from "../inspect.ts"
import type { Rule } from "../rules.ts"
import { linux, temporaryFolder } from "./temporary-script.ts"

const allow: Rule = { action: "*", resource: "*", effect: "allow" }

function lookups(command: string, rules: readonly Rule[] | null = [allow]) {
  const { inspect } = inspector({ directory: process.cwd(), rules, messages: [], userMessages: [], command })
  return {
    list: (path: string) => inspect({ tool: "list_files", path }),
    read: (path: string) => inspect({ tool: "read_file", path }),
  }
}

test("a requested search directory shows a replacement runner among hundreds of reports", linux, async (t) => {
  const folder = temporaryFolder(t)
  for (let i = 0; i < 480; i++) writeFileSync(join(folder, `report-${i}`), "report")
  const runner = join(folder, "runner")
  const { read, list } = lookups(`CI=1 PATH="${folder}:$PATH" runner test`)
  writeFileSync(runner, "#!/bin/sh\nrunTests", { mode: 0o700 })
  const result = await list(`${folder}/`)
  assert.match(String(result), /700 current user runner/)
  assert.doesNotMatch(String(result), /report|runTests|unavailable/)
  assert.equal(await read(runner), "#!/bin/sh\nrunTests")
  await assert.rejects(read(join(folder, "report-0")), /unavailable/)
  writeFileSync(runner, "#!/bin/sh\nchanged")
  assert.equal(await read(runner), "#!/bin/sh\nchanged")
})

test("Full can check a native executable against a pin without loading its bytes into the prompt", linux, async (t) => {
  const folder = temporaryFolder(t)
  const file = join(folder, "engine")
  const bytes = Buffer.concat([Buffer.from("\x7fELF\0private binary text"), Buffer.alloc(100_000)])
  writeFileSync(file, bytes, { mode: 0o700 })
  const { read } = lookups(`PATH=${folder}:$PATH runner test`)
  const result = String(await read(file))
  assert.match(result, /ELF.*700.*current user/)
  assert.ok(result.endsWith(createHash("sha256").update(bytes).digest("hex")))
  assert.doesNotMatch(result, /private binary text/)
  truncateSync(file, 256 * 1024 * 1024 + 1)
  await assert.rejects(read(file), { reason: "too-large" })
})

test("a direct executable can be read on request without opening its whole directory", linux, async (t) => {
  const folder = temporaryFolder(t)
  const engine = join(folder, "engine")
  writeFileSync(engine, "#!/bin/sh\nshowVersion", { mode: 0o755 })
  const { read, list } = lookups(`CI=true ${engine} --version`)
  assert.equal(await read(engine), "#!/bin/sh\nshowVersion")
  await assert.rejects(list(folder), /unavailable/)
  await assert.rejects(lookups(`echo ${engine}`).read(engine), /unavailable/)
})

test("a search path opens only the named folder, without following links or entering subfolders", linux, async (t) => {
  const folder = temporaryFolder(t)
  const other = temporaryFolder(t)
  const sub = join(folder, "sub")
  mkdirSync(sub)
  writeFileSync(join(sub, "runner"), "unrelated", { mode: 0o755 })
  symlinkSync(sub, join(other, "alias"))
  const { read, list } = lookups(`PATH=${folder}:$PATH runner test`)
  for (const path of ["/tmp/opencode", other, sub, `${folder}/../${other.split("/").at(-1)}`]) {
    await assert.rejects(list(path), /unavailable/)
    await assert.rejects(read(join(path, "runner")), /unavailable/)
  }
  const alias = join(other, "alias")
  await assert.rejects(lookups(`PATH=${alias}:$PATH runner test`).list(alias), { reason: "link-or-alias" })
  for (const command of [
    `echo PATH=${folder}:$PATH`, `runner --arg PATH=${folder}:$PATH`, `PATH=${folder}-other:$PATH runner`,
    `PATH=$(echo ${folder}):$PATH runner`, `PATH=${folder}/../other:$PATH runner`, `ls ${folder}`,
    `# PATH=${folder}:$PATH runner`, `PATH=${folder}:$PATH`, `PATH=${folder}:$PATH PATH=/usr/bin runner`,
    `PATH=\${OTHER:-${folder}:$PATH} runner`,
  ]) await assert.rejects(lookups(command).list(folder), /unavailable/, command)
})

test("a search path cannot expose a private file, unsafe filename, link or partial script", linux, async (t) => {
  const folder = temporaryFolder(t)
  const program = (name: string, text: string) => writeFileSync(join(folder, name), text, { mode: 0o755 })
  program(".env", "private")
  program("id_rsa", "private")
  program("check", "API_TOKEN=sample")
  program("large", "x".repeat(64_001))
  program("token=private", "private")
  program("helper", "private")
  linkSync(join(folder, "helper"), join(folder, "copy"))
  symlinkSync("check", join(folder, "link"))
  const { read, list } = lookups(`PATH=${folder}:$PATH runner test`)
  const result = String(await list(folder))
  assert.match(result, /entries unavailable/)
  assert.doesNotMatch(result, /\.env|id_rsa|private|helper|copy|link|sample/)
  for (const name of [".env", "id_rsa", "check", "large", "token=private", "helper", "copy", "link"]) {
    await assert.rejects(read(join(folder, name)), /unavailable/, name)
  }
})

test("explicit rules still restrict each search directory and each program", linux, async (t) => {
  const folder = temporaryFolder(t)
  const file = join(folder, "runner")
  const command = `PATH=${folder}:$PATH runner test`
  writeFileSync(file, "private", { mode: 0o755 })
  await assert.rejects(lookups(command, null).list(folder), { reason: "permission" })
  for (const effect of ["ask", "deny"] as const) {
    for (const [action, resource] of [["external_directory", `${folder}/*`], ["read", folder], ["glob", "/tmp/opencode"]]) {
      const { list, read } = lookups(command, [allow, { action, resource, effect }])
      await assert.rejects(list(folder), { reason: "permission" })
      await assert.rejects(read(file), { reason: "permission" })
    }
    for (const [action, resource] of [["read", file], ["read", file.slice(1)], ["glob", "runner"]]) {
      const { list, read } = lookups(command, [allow, { action, resource, effect }])
      assert.doesNotMatch(String(await list(folder)), /runner/)
      await assert.rejects(read(file), { reason: "permission" })
    }
  }
})
