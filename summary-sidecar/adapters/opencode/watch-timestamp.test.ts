import assert from "node:assert/strict"
import { test } from "node:test"
import { watchTimestamp } from "./watch-timestamp.ts"

const updatedAt = new Date(2026, 11, 29, 9, 5).getTime()
const minute = 60_000

test("a server clock ahead of the terminal shows absolute times until the terminal catches up", t => {
  const checkedAt = updatedAt + 30 * minute
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: updatedAt - 10_000 })
  const labels: string[] = []
  const stop = watchTimestamp({ updatedAt, checkedAt }, label => labels.push(label))
  assert.equal(labels[0], "Updated 29 Dec 2026, 09:05 · Checked 29 Dec 2026, 09:35")
  t.mock.timers.tick(10_000)
  assert.equal(labels[1], "Updated 29 Dec 2026, 09:05 (just now) · Checked 29 Dec 2026, 09:35")
  stop()
})

test("the open dialog updates both ages at their minute boundaries and stops on close", t => {
  const checkedAt = updatedAt + 20_000
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: checkedAt })
  const labels: string[] = []
  const stop = watchTimestamp({ updatedAt, checkedAt }, label => labels.push(label))
  assert.match(labels[0], /\(just now\) · Checked just now/)
  t.mock.timers.tick(40_000)
  assert.match(labels[1], /\(1 min ago\) · Checked just now/)
  t.mock.timers.tick(20_000)
  assert.match(labels[2], /\(1 min ago\) · Checked 1 min ago/)
  stop()
  t.mock.timers.tick(minute)
  assert.equal(labels.length, 3)
})
