// canonical source: sidecar-core/use-watch.tsx@21c1fbe sha256:c88ad54f9066a68aca57cab98f4695bd0a0666a00b9bc8ffe772649250517e80 - @generated vendored copy, do not edit here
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
