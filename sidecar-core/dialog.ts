// The large, centred dialog that the sidecars open.
import type { JSX } from "@opentui/solid"

export interface Dialog {
  show(render: () => JSX.Element, onClose: () => void): void
  set(options: { size: "large", centered: boolean }): void
  clear(): void
}

/** Returns a function that closes this dialog, and leaves a dialog that replaced it alone. */
export function openDialog(dialog: Dialog, render: () => JSX.Element, onClose: () => void) {
  let isOpen = true
  function close() {
    if (isOpen) dialog.clear()
  }
  dialog.show(render, () => {
    isOpen = false
    onClose()
  })
  try {
    dialog.set({ size: "large", centered: true })
  } catch (error) {
    close()
    throw error
  }
  return close
}
