// The dialog reads the catalogue only while it is open in the session's location.
import type { Plugin } from "@opencode/plugin/tui"
import type { MouseEvent } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import type { ModelLimits } from "./core/sidebar.js"
import { Compaction } from "./rpc.ts"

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

export function openModels(
  context: Plugin.Context,
  { sessionID, directory }: { sessionID: string, directory: string },
  render: () => JSX.Element,
  show: (models: ModelLimits[] | null) => void,
) {
  const rpc = context.client.rpc(Compaction)
  let revision = 0
  let open = true
  const isCurrent = (request: number) => open && request === revision

  async function read(request: number) {
    let models: ModelLimits[] | null = null
    try {
      models = await rpc.models({ sessionID }, { location: { directory } }) as ModelLimits[]
    } catch {
      // A disconnected server cannot confirm which limits apply to this account.
    }
    if (isCurrent(request)) show(models)
  }

  function refresh() {
    const request = ++revision
    // A single reload can announce both configuration and model changes.
    queueMicrotask(() => {
      if (isCurrent(request)) void read(request)
    })
  }

  function close() {
    if (open) context.ui.dialog.clear()
  }
  const off: Array<() => void> = []
  context.ui.dialog.show(render, () => {
    open = false
    for (const stop of off) stop()
  })
  try {
    context.ui.dialog.set({ size: "large", centered: true })
    for (const type of ["server.connected", "config.updated", "model.updated"] as const) {
      off.push(context.data.on(type, refresh))
    }
  } catch (error) {
    close()
    throw error
  }
  void read(revision)
  return close
}
