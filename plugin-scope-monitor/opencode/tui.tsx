// The footer follows the server's status. Opening a session never requests a review.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { Show, createMemo, createSignal } from "solid-js"
import { click } from "../sidecar-core/click.ts"
import { openDialog } from "../sidecar-core/dialog.ts"
import { useWatch } from "../sidecar-core/use-watch.tsx"
import { watchSession } from "../sidecar-core/watch.ts"
import { ScopeMonitor, type Status } from "./rpc.ts"
import { ScopeDialog } from "./dialog.tsx"

function Footer(props: { sessionID?: string }) {
  const ctx = usePlugin()
  const rpc = ctx.client.rpc(ScopeMonitor)
  const [status, show] = createSignal<Status>()
  const [hovered, hover] = createSignal(false)
  let close: (() => void) | undefined
  const session = () => props.sessionID ? ctx.data.session.get(props.sessionID) : undefined
  const directory = createMemo(() => {
    if (!props.sessionID) return (ctx.location ?? ctx.data.location.default()).directory
    const current = session()
    if (current && !current.parentID && current.time.archived === undefined && current.agent !== "plan") return current.location.directory
  })
  const clear = () => {
    close?.()
    show(undefined)
  }
  useWatch(directory, clear, directory => {
    const sessionID = props.sessionID ?? ""
    const watch = watchSession({
      data: ctx.data, updates: rpc.events, sessionID, directory,
      read: async signal => await rpc.status({ sessionID }, { location: { directory }, signal }) as Status,
      show, lost: clear,
    })
    return { dispose() { close?.(); watch.dispose() } }
  })
  const visible = () => directory() && status()
  function open() {
    const path = directory()
    const sessionID = props.sessionID ?? ""
    if (close || !visible() || !path) return
    close = openDialog(ctx.ui.dialog, () => (
      <Show when={visible()}>{(value: () => Status) =>
        <ScopeDialog sessionID={sessionID} directory={path} status={value()} />}
      </Show>
    ), () => { close = undefined })
  }
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [{ id: "scope-monitor.show", title: "Show session scope", palette: true, enabled: () => !!visible(), run: open }],
  }))
  return (
    <Show when={visible()}>
      {(value: () => Status) => (
        <box height={1} flexShrink={0} onMouse={click(open)}
          onMouseOver={() => hover(true)} onMouseOut={() => hover(false)}
          backgroundColor={hovered() ? ctx.theme.background.raised.high : undefined}>
          <text selectable={false} wrapMode="none" flexShrink={0}
            fg={value().pending || value().state === "error" ? ctx.theme.text.feedback.warning.base : ctx.theme.text.muted}>
            Scope: {value().pending ? `pending (${value().pending})` : value().state}
            {!value().pending && value().nudges > 0 ? ` · ${value().nudges}` : ""}
          </text>
        </box>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "scope-monitor.tui",
  setup(ctx) {
    return ctx.ui.slot({ append: "prompt.footer.status", render: footer => <Footer sessionID={footer.sessionID} /> })
  },
})
