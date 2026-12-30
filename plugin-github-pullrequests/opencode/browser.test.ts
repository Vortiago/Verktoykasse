import assert from "node:assert/strict"
import { test } from "node:test"
import { browserCommand } from "./browser.ts"

test("opens only a canonical PR link as an argument to the local browser launcher", () => {
  const url = "https://github.com/octo/repo/pull/12"
  assert.deepEqual(browserCommand(url, "linux"), { file: "xdg-open", args: [url] })
  assert.deepEqual(browserCommand(url, "darwin"), { file: "open", args: [url] })
  assert.deepEqual(browserCommand(url, "win32"), { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] })
  assert.throws(() => browserCommand(`${url}?query=unexpected`, "linux"), /Invalid GitHub/)
})
