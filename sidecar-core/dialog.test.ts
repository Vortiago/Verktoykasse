import assert from "node:assert/strict"
import { test } from "node:test"
import { openDialog, type Dialog } from "./dialog.ts"

/** Like OpenCode's dialog, one is open at a time and a new one dismisses the last. */
function fakeDialog() {
  const calls: unknown[] = []
  let dismiss = () => {}
  const dialog: Dialog = {
    show(_render, onClose) {
      dismiss()
      dismiss = onClose
      calls.push("show")
    },
    set: options => { calls.push(options) },
    clear() {
      calls.push("clear")
      dismiss()
      dismiss = () => {}
    },
  }
  return { dialog, calls }
}

test("a dialog opens large and centred, and closes once", t => {
  const { dialog, calls } = fakeDialog()
  const onClose = t.mock.fn()
  const close = openDialog(dialog, () => null, onClose)
  close()
  close()
  assert.deepEqual(calls, ["show", { size: "large", centered: true }, "clear"])
  assert.equal(onClose.mock.callCount(), 1)
})

test("closing a replaced dialog leaves the new one open", () => {
  const { dialog, calls } = fakeDialog()
  const closeFirst = openDialog(dialog, () => null, () => {})
  openDialog(dialog, () => null, () => {})
  closeFirst()
  assert.ok(!calls.includes("clear"))
})

test("a dialog that cannot be sized does not stay open", t => {
  const { dialog } = fakeDialog()
  dialog.set = () => { throw new Error("unavailable") }
  const onClose = t.mock.fn()
  assert.throws(() => openDialog(dialog, () => null, onClose), /unavailable/)
  assert.equal(onClose.mock.callCount(), 1)
})
