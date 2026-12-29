// The footer reads the mode on connection. Only an open dialog requests session activity.
import type { JSX } from "@opentui/solid"
import { parseModel } from "./options.ts"
import { AutoMode, type ReviewStatus, type Status } from "./rpc.ts"
import { openDialog, type Dialog } from "./sidecar-core/dialog.ts"
import { watchEvents } from "./sidecar-core/watch.ts"

// Update the elapsed seconds while a review is visible.
const REFRESH_MS = 1_000

export interface StatusContext {
  readonly client: {
    rpc(contract: typeof AutoMode): {
      status(input: { sessionID?: string }, options: { location: { directory: string } }): Promise<unknown>
    }
  }
  readonly data: { on(event: "server.connected" | "config.updated" | "plugin.updated", callback: () => void): () => void }
  readonly ui: { readonly dialog: Dialog }
}

export function decisionLabel(mode: Status["mode"], effect?: ReviewStatus["effect"]) {
  if (!effect) return "Checking"
  if (mode === "log") return `Would ${effect}`
  return { allow: "Allowed", deny: "Denied", ask: "Asked" }[effect]
}

function passLabel(name: string, variant?: string) {
  return variant ? `${name} (${variant})` : name
}

export function reviewSettings({ model, quickPass, quickVariant }: Status) {
  if (!model) return
  const { providerID, id, variant } = parseModel(model)
  const full = passLabel("Full review", variant)
  const passes = quickPass ? `${passLabel("Quick pass", quickVariant ?? variant)} → ${full} if needed` : `${full} only`
  return { model: `${providerID}/${id}`, passes }
}

export function watchStatus(
  context: StatusContext,
  sessionID: string | undefined,
  directory: string,
  show: (status: Status | undefined) => void,
) {
  const rpc = context.client.rpc(AutoMode)
  let current: Status | undefined
  let closeDialog: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function publish(status: Status | undefined) {
    current = status
    show(status)
  }

  const watch = watchEvents({
    data: context.data,
    events: ["server.connected", "config.updated", "plugin.updated"],
    async read() {
      clearTimeout(timer)
      return await rpc.status(closeDialog && sessionID ? { sessionID } : {}, { location: { directory } }) as Status
    },
    show(status) {
      publish(status)
      if (closeDialog && sessionID && status.mode !== "misconfigured") timer = setTimeout(watch.refresh, REFRESH_MS)
    },
    lost() {
      // A stale label would claim a protection that may be gone.
      publish(undefined)
      closeDialog?.()
    },
  })

  return {
    open(render: () => JSX.Element) {
      if (!current || closeDialog) return
      closeDialog = openDialog(context.ui.dialog, render, () => {
        closeDialog = undefined
        clearTimeout(timer)
      })
      if (sessionID) void watch.refresh()
    },
    dispose() {
      watch.dispose()
      clearTimeout(timer)
      current = undefined
      closeDialog?.()
    },
  }
}
