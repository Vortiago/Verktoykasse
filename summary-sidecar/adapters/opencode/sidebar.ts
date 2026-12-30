// One subscription owns the sidebar and its open dialog for the visible session.
import type { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import { openDialog } from "../../sidecar-core/dialog.ts"
import { watchSession } from "../../sidecar-core/watch.ts"
import { SummarySidecar, type Status } from "./rpc.ts"

export function watchSummary(
  context: Plugin.Context,
  sessionID: string,
  location: { directory: string },
  show: (status: Status | undefined) => void,
) {
  const rpc = context.client.rpc(SummarySidecar)
  let current: Status | undefined
  let closeDialog: (() => void) | undefined

  function publish(status: Status | undefined) {
    if (!status) closeDialog?.()
    current = status
    show(status)
  }

  function lost() {
    if (current) publish({ ...current, busy: false, problem: "Could not reach the summary sidecar." })
  }

  const watch = watchSession({
    data: context.data,
    updates: rpc.events,
    sessionID,
    directory: location.directory,
    read: async () => await rpc.get({ sessionID }, { location }) as Status,
    show: status => publish(status.model ? status : undefined),
    lost,
  })
  return {
    open(render: () => JSX.Element) {
      if (!current || closeDialog) return
      closeDialog = openDialog(context.ui.dialog, render, () => { closeDialog = undefined })
    },
    async refresh() {
      if (!current || current.busy) return
      const isNewest = watch.begin()
      publish({ ...current, busy: true })
      try {
        await rpc.refresh({ sessionID }, { location })
      } catch {
        if (isNewest()) lost()
        return
      }
      if (isNewest()) await watch.refresh()
    },
    dispose() {
      current = undefined
      closeDialog?.()
      watch.dispose()
    },
  }
}
