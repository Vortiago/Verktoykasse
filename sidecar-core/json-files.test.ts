import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { createFileStore } from "./file-store.js"
import { appendJsonLine, replaceFile, sessionPath } from "./json-files.ts"

function tempFolder(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "sidecar-core-"))
  t.after(() => rmSync(folder, { recursive: true }))
  return folder
}

test("a session ID cannot leave the folder", () => {
  assert.equal(sessionPath("state", "../ses/1", ".json"), join("state", ".._ses_1.json"))
})

test("replacing a file leaves nothing else behind, also when it fails", t => {
  const folder = tempFolder(t)
  replaceFile(join(folder, "a.json"), "1")
  replaceFile(join(folder, "a.json"), "2")
  assert.equal(readFileSync(join(folder, "a.json"), "utf8"), "2")
  mkdirSync(join(folder, "taken", "child"), { recursive: true })
  assert.throws(() => replaceFile(join(folder, "taken"), "3"))
  assert.deepEqual(readdirSync(folder).sort(), ["a.json", "taken"])
})

test("a log gets its folder, one line per entry, and an owner-only file", t => {
  const file = join(tempFolder(t), "new", "log.jsonl")
  appendJsonLine(file, { a: 1 })
  appendJsonLine(file, { b: "x\ny" })
  assert.deepEqual(readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line)), [{ a: 1 }, { b: "x\ny" }])
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600)
})

test("a log that cannot be written reports it and does not throw", t => {
  const reported = t.mock.method(console, "error", () => {})
  const notAFolder = join(tempFolder(t), "file")
  writeFileSync(notAFolder, "")
  appendJsonLine(join(notAFolder, "log.jsonl"), {})
  assert.equal(reported.mock.callCount(), 1)
})

test("only the owner can read the saved state, because it describes the conversation", { skip: process.platform === "win32" }, t => {
  const folder = tempFolder(t)
  createFileStore(folder).save("ses_1", { seen: [], data: "Fix the login" })
  assert.equal(statSync(join(folder, "ses_1.json")).mode & 0o777, 0o600)
})
