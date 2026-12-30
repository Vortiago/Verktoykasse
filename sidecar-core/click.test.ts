import assert from "node:assert/strict"
import { test } from "node:test"
import { click } from "./click.ts"

function mouse() {
  const seen = { clicks: 0, stopped: 0 }
  const handler = click(() => { seen.clicks++ })
  const send = (type: string, button = 0, isDragging = false) =>
    handler({ type, button, isDragging, stopPropagation: () => { seen.stopped++ } })
  return { seen, send }
}

test("a left press and release is one click, and only that release is consumed", () => {
  const { seen, send } = mouse()
  for (const type of ["over", "down", "up", "up"]) send(type)
  assert.deepEqual(seen, { clicks: 1, stopped: 1 })
})

test("another button is no click", () => {
  const { seen, send } = mouse()
  send("down", 2)
  send("up", 2)
  assert.deepEqual(seen, { clicks: 0, stopped: 0 })
})

test("a drag is no click, also when an ordinary release follows it", () => {
  const { seen, send } = mouse()
  for (const type of ["down", "drag", "drag-end", "up"]) send(type)
  send("down")
  send("up", 0, true)
  assert.deepEqual(seen, { clicks: 0, stopped: 0 })
})
