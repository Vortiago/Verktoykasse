import assert from "node:assert/strict"
import { test } from "node:test"
import { summaryTimestamp, watchTimestamp } from "./timestamp.ts"

const updatedAt = new Date(2026, 11, 29, 9, 5).getTime()
const minute = 60_000

test("the pitch shows its local date, 24-hour time and age without repeating the initial check", () => {
  const times = { updatedAt, checkedAt: updatedAt }
  assert.equal(summaryTimestamp(times, updatedAt + minute - 1), "Updated 29 Dec 2026, 09:05 (just now)")
  assert.equal(summaryTimestamp(times, updatedAt + minute), "Updated 29 Dec 2026, 09:05 (1 min ago)")
  assert.equal(summaryTimestamp(times, updatedAt + 119 * minute), "Updated 29 Dec 2026, 09:05 (1 hr ago)")
  assert.equal(summaryTimestamp(times, updatedAt + 48 * 60 * minute), "Updated 29 Dec 2026, 09:05 (2 days ago)")
})

test("a later check shows how recently the model confirmed the older pitch", () => {
  const times = { updatedAt, checkedAt: updatedAt + 10 * minute }
  assert.equal(summaryTimestamp(times, updatedAt + 12 * minute), "Updated 29 Dec 2026, 09:05 (12 min ago) · Checked 2 min ago")
})

test("a legacy pitch shows only known times", () => {
  assert.equal(summaryTimestamp({}, updatedAt), "Update time unknown")
  assert.equal(summaryTimestamp({ checkedAt: updatedAt }, updatedAt), "Checked 29 Dec 2026, 09:05 (just now)")
})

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

test("a clock correction does not hide the most recent check", () => {
  const times = { updatedAt, checkedAt: updatedAt - 60 * minute }
  assert.equal(summaryTimestamp(times, updatedAt - 55 * minute), "Updated 29 Dec 2026, 09:05 · Checked 5 min ago")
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
