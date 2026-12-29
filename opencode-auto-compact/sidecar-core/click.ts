// canonical source: sidecar-core/click.ts@21c1fbe sha256:652a8290cb7e836e6f21da7bed2390cd95294e73f460bc1465a3b52c9a3b8183 - @generated vendored copy, do not edit here
// A left click for a terminal element. Use it as `onMouse`, because it follows the whole gesture.

interface MouseEvent {
  readonly type: string
  readonly button: number
  readonly isDragging?: boolean
  stopPropagation(): void
}

export function click(action: () => void) {
  let pressed = false
  return (event: MouseEvent) => {
    if (event.type === "down") pressed = event.button === 0
    // OpenTUI sends a normal release after the captured drag ends.
    if (event.type === "drag" || event.type === "drag-end") pressed = false
    if (event.type !== "up" || !pressed) return
    pressed = false
    if (event.button !== 0 || event.isDragging) return
    event.stopPropagation()
    action()
  }
}
