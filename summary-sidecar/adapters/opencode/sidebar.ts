// One subscription owns the sidebar and its open dialog for the visible session.
import type { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import { SummarySidecar, type Status } from "./rpc.ts"

export function watchSummary(
  context: Plugin.Context,
  sessionID: string,
  location: { directory: string },
  show: (status: Status | undefined) => void,
) {
  const rpc = context.client.rpc(SummarySidecar)
  let current: Status | undefined
  let revision = 0
  let disposed = false
  let isOpen = false
  let stop: (() => void) | undefined

  function close() {
    if (isOpen) context.ui.dialog.clear()
  }

  function publish(status: Status | undefined) {
    if (!status) close()
    current = status
    show(status)
  }

  function disconnected() {
    if (current) publish({ ...current, busy: false, problem: "Could not reach the summary sidecar." })
  }

  async function read() {
    const request = ++revision
    try {
      const status = await rpc.get({ sessionID }, { location }) as Status
      if (!disposed && request === revision) publish(status.model ? status : undefined)
    } catch {
      if (!disposed && request === revision) disconnected()
    }
  }

  function connect() {
    stop?.()
    stop = rpc.events.on("updated", event => {
      if (event.data.sessionID !== sessionID) return
      if (event.location && event.location.directory !== location.directory) return
      void read()
    })
    void read()
  }

  connect()
  const offConnected = context.data.on("server.connected", connect)
  const offUpdated = context.data.on("config.updated", connect)
  return {
    open(render: () => JSX.Element) {
      if (disposed || !current || isOpen) return
      context.ui.dialog.show(render, () => { isOpen = false })
      isOpen = true
      context.ui.dialog.set({ size: "medium", centered: true })
    },
    async refresh() {
      if (disposed || !current || current.busy) return
      const request = ++revision
      publish({ ...current, busy: true })
      try {
        await rpc.refresh({ sessionID }, { location })
        if (!disposed && request === revision) await read()
      } catch {
        if (!disposed && request === revision) disconnected()
      }
    },
    dispose() {
      disposed = true
      close()
      stop?.()
      offConnected()
      offUpdated()
    },
  }
}
