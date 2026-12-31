// The footer follows the server's status. Opening a session never requests a review.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { Show, createSignal } from "solid-js"
import { useWatch } from "../sidecar-core/use-watch.tsx"
import { watchSession } from "../sidecar-core/watch.ts"
import { ScopeMonitor, type Status } from "./rpc.ts"

function Footer(props: { sessionID?: string }) {
  const ctx = usePlugin()
  const rpc = ctx.client.rpc(ScopeMonitor)
  const [status, show] = createSignal<Status>()
  const session = () => props.sessionID ? ctx.data.session.get(props.sessionID) : undefined
  const directory = () => props.sessionID
    ? session()?.location.directory
    : (ctx.location ?? ctx.data.location.default()).directory
  const clear = () => show(undefined)
  useWatch(directory, clear, directory => {
    const sessionID = props.sessionID ?? ""
    return watchSession({
      data: ctx.data, updates: rpc.events, sessionID, directory,
      read: async signal => await rpc.status({ sessionID }, { location: { directory }, signal }) as Status,
      show, lost: clear,
    })
  })
  return (
    <Show when={!session()?.parentID && session()?.agent !== "plan" && status()}>
      {(value: () => Status) => (
        <text selectable={false} wrapMode="none" flexShrink={0}
          fg={value().state === "error" ? ctx.theme.text.feedback.warning.base : ctx.theme.text.muted}>
          Scope: {value().state}{value().nudges > 0 ? ` · ${value().nudges}` : ""}
        </text>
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
