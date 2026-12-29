// The footer reads the mode on connection. Only an open dialog requests session activity.
import type { JSX } from "@opentui/solid"
import { AutoMode, type ReviewStatus, type Status } from "./rpc.ts"

// Update the elapsed seconds while a review is visible.
const REFRESH_MS = 1_000

export interface StatusContext {
  readonly client: {
    rpc(contract: typeof AutoMode): {
      status(input: { sessionID?: string }, options: { location: { directory: string } }): Promise<unknown>
    }
  }
  readonly data: { on(event: "server.connected" | "config.updated" | "plugin.updated", callback: () => void): () => void }
  readonly ui: {
    readonly dialog: {
      show(render: () => JSX.Element, onClose: () => void): void
      set(options: { size: "large"; centered: boolean }): void
      clear(): void
    }
  }
}

export function click(action: () => void) {
  return (event: { button: number; isDragging?: boolean; stopPropagation(): void }) => {
    if (event.button !== 0 || event.isDragging) return
    event.stopPropagation()
    action()
  }
}

export function decisionLabel(mode: Status["mode"], effect?: ReviewStatus["effect"]) {
  if (!effect) return "Checking"
  if (mode === "log") return `Would ${effect}`
  return { allow: "Allowed", deny: "Denied", ask: "Asked" }[effect]
}

export function watchStatus(
  context: StatusContext,
  sessionID: string | undefined,
  directory: string,
  show: (status: Status | undefined) => void,
) {
  const rpc = context.client.rpc(AutoMode)
  const { dialog } = context.ui
  let current: Status | undefined
  let isOpen = false
  let revision = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function stop() {
    revision++
    clearTimeout(timer)
  }

  async function refresh() {
    stop()
    const request = revision
    const details = isOpen && sessionID
    try {
      const status = await rpc.status(details ? { sessionID } : {}, { location: { directory } }) as Status
      if (request !== revision) return
      current = status
      show(status)
      if (isOpen && details && status.mode !== "misconfigured") timer = setTimeout(refresh, REFRESH_MS)
    } catch {
      // A stale label would claim a protection that may be gone.
      if (request !== revision) return
      current = undefined
      show(undefined)
      if (isOpen) dialog.clear()
    }
  }

  void refresh()
  const connected = context.data.on("server.connected", refresh)
  const updated = context.data.on("config.updated", refresh)
  const plugins = context.data.on("plugin.updated", refresh)
  return {
    open(render: () => JSX.Element) {
      if (!current || isOpen) return
      isOpen = true
      dialog.show(render, () => {
        isOpen = false
        clearTimeout(timer)
      })
      dialog.set({ size: "large", centered: true })
      if (sessionID) void refresh()
    },
    dispose() {
      stop()
      current = undefined
      connected()
      updated()
      plugins()
      if (isOpen) dialog.clear()
    },
  }
}
