// Each test owns a separate folder under the path the reviewer recognises.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import type { TestContext } from "node:test"

export const linux = { skip: process.platform !== "linux" }

export function temporaryFolder(t: TestContext) {
  mkdirSync("/tmp/opencode", { recursive: true })
  const folder = mkdtempSync("/tmp/opencode/auto-mode-script-")
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}
