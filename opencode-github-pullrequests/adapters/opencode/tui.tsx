import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal } from "solid-js"
import { click } from "../../sidecar-core/click.ts"
import { useWatch } from "../../sidecar-core/use-watch.tsx"
import { watchSession } from "../../sidecar-core/watch.ts"
import { pullRequestRef } from "../../jobs/pullrequests.ts"
import { openPullRequest } from "./browser.ts"
import { PullRequests, type WireList } from "./rpc.ts"

const STATE_COLOURS = {
  open: "success",
  draft: "warning",
  merged: "info",
  abandoned: "error",
} as const

function PullRequestRow(props: { request: WireList["pullRequests"][number] }) {
  const context = usePlugin()
  const ref = pullRequestRef(props.request.url)
  if (!ref) return null
  const text = () => context.theme.text
  const state = () => props.request.state
  const squareColour = () => {
    const current = state()
    return current ? text().feedback[STATE_COLOURS[current]].base : text().faint
  }

  return (
    <text
      fg={text().muted}
      selectable={false}
      wrapMode="none"
      onMouse={click(() => {
        void openPullRequest(ref.url).catch(() => context.ui.toast.show({
          title: "Could not open pull request", message: ref.url, variant: "error",
        }))
      })}
    >
      <span style={{ fg: squareColour() }}>▪</span>
      {/* A bare #145 can be interpreted as a hex colour by terminal clients. */}
      {` PR ${ref.number} · ${state() ?? "checking"} · ${props.request.title || ref.repository}`}
    </text>
  )
}

function Sidebar(props: { sessionID: string }) {
  const context = usePlugin()
  const rpc = context.client.rpc(PullRequests)
  const [list, setList] = createSignal<WireList>()
  const directory = createMemo(() => context.data.session.get(props.sessionID)?.location.directory)

  useWatch(directory, () => setList(undefined), path => {
    const { sessionID } = props
    return watchSession({
      data: context.data,
      updates: rpc.events,
      sessionID,
      directory: path,
      read: async () => await rpc.list({ sessionID }, { location: { directory: path } }) as unknown as WireList,
      show: setList,
      lost() {}, // Keep the last list during reconnects.
    })
  })

  return (
    <Show when={list()?.pullRequests.length}>
      <box flexDirection="column" flexShrink={0}>
        <text fg={context.theme.text.base}>Pull requests</text>
        <For each={list()?.pullRequests}>{request => <PullRequestRow request={request} />}</For>
        <Show when={list()?.problem}>
          <text fg={context.theme.text.muted}>{list()?.problem}</text>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-github-pullrequests.tui",
  setup(context) {
    return context.ui.slot({
      append: "sidebar.content",
      render: slot => (
        <Show when={slot.sessionID} keyed>
          {(sessionID: string) => <Sidebar sessionID={sessionID} />}
        </Show>
      ),
    })
  },
})
