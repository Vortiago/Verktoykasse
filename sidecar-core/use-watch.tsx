// Ties a watch to a component. A .tsx file for the reason in dialog-frame.tsx.
import { createEffect, onCleanup } from "solid-js"

/**
 * Starts a watch when the directory is known, and a new one when it or anything `start` reads
 * changes. `clear` drops what the last watch showed. Returns the running watch.
 */
export function useWatch<Watch extends { dispose(): void }>(
  directory: () => string | undefined,
  clear: () => void,
  start: (directory: string) => Watch,
) {
  let running: Watch | undefined
  createEffect(() => {
    const path = directory()
    clear()
    if (!path) return
    const watch = running = start(path)
    onCleanup(() => {
      watch.dispose()
      running = undefined
    })
  })
  return () => running
}
