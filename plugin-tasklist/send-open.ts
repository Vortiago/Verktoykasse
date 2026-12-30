// A fast submission can finish between the two presses of a double click.
const DOUBLE_CLICK_MS = 500

/** Each session has its own button. A failed submission permits an immediate retry. */
export function createSendAction() {
  let sending = false
  let sentAt = -Infinity
  return {
    get sending() { return sending },
    async run(submit: () => Promise<boolean>, redraw: () => void) {
      const pressedAt = Date.now()
      if (sending || pressedAt - sentAt < DOUBLE_CLICK_MS) return
      sending = true
      try {
        redraw()
        if (await submit()) sentAt = pressedAt
      } finally {
        sending = false
        redraw()
      }
    }
  }
}
