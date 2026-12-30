// The dialog reads the catalogue only while it is open in the session's location.
import type { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import type { ModelLimits } from "../core/sidebar.js"
import { Compaction } from "./rpc.ts"
import { openDialog } from "../sidecar-core/dialog.ts"
import { watchEvents } from "../sidecar-core/watch.ts"

export function openModels(
  context: Plugin.Context,
  { sessionID, directory }: { sessionID: string, directory: string },
  render: () => JSX.Element,
  show: (models: ModelLimits[] | null) => void,
) {
  const rpc = context.client.rpc(Compaction)
  let watch: ReturnType<typeof watchEvents> | undefined
  const close = openDialog(context.ui.dialog, render, () => watch?.dispose())
  watch = watchEvents({
    data: context.data,
    events: ["server.connected", "config.updated", "model.updated"],
    read: async () => await rpc.models({ sessionID }, { location: { directory } }) as ModelLimits[],
    show,
    // A disconnected server cannot confirm which limits apply to this account.
    lost: () => show(null),
  })
  return close
}
