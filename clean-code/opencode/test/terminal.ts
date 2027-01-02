// A private tmux socket keeps the test away from the user's terminals.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"

export const hasTerminal = spawnSync("tmux", ["-V"]).status === 0

// A cold terminal starts its own server. Sample ten frames per second to limit tmux processes.
const FRAME_TIMEOUT_MS = 10_000
const FRAME_INTERVAL_MS = 100

export function terminal(t: TestContext, home: string, env: NodeJS.ProcessEnv) {
  const options = {
    cwd: home, env: { ...env, SHELL: "/bin/sh", LANG: "C.UTF-8", TERM: "xterm-256color" }, encoding: "utf8" as const,
  }
  const socket = ["-S", join(home, "test.sock"), "-f", "/dev/null"]
  const tmux = (...args: string[]) => execFileSync("tmux", [...socket, ...args], options)
  tmux("new-session", "-d", "-x", "156", "-y", "42", "opencode", "--standalone")
  t.after(() => { spawnSync("tmux", [...socket, "kill-server"], options) })

  async function screen(pattern: RegExp) {
    const deadline = Date.now() + FRAME_TIMEOUT_MS
    while (Date.now() < deadline) {
      const contents = tmux("capture-pane", "-p")
      if (pattern.test(contents)) return contents
      await delay(FRAME_INTERVAL_MS)
    }
    assert.fail(`expected ${pattern} in the isolated terminal:\n${tmux("capture-pane", "-p")}`)
  }

  function click(contents: string, label: string) {
    const rows = contents.split("\n")
    // The note in the transcript also contains "review:". The footer is below it.
    const row = rows.findLastIndex(line => line.includes(label))
    assert.ok(row >= 0)
    const position = `${rows[row].indexOf(label) + 2};${row + 1}`
    tmux("send-keys", "-l", `\x1b[<0;${position}M\x1b[<0;${position}m`)
  }

  function foreground(label: string) {
    const line = tmux("capture-pane", "-ep").split("\n").findLast(row => row.includes(label))
    assert.ok(line, `expected ${label} in the isolated terminal`)
    const before = line.slice(0, line.indexOf(label))
    const rgb = [...before.matchAll(/\x1b\[(?:\d+;)*?38;2;(\d+);(\d+);(\d+)[;m]/g)].at(-1)
    assert.ok(rgb, `expected a true-colour foreground before ${label}, got ${JSON.stringify(before)}`)
    return rgb.slice(1).map(Number)
  }

  return {
    screen, click, foreground,
    press: (key: string) => tmux("send-keys", key),
    resize: (columns: number, rows: number) => tmux("resize-window", "-x", String(columns), "-y", String(rows)),
  }
}
