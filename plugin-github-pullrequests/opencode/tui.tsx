import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createMemo, createSignal, untrack } from "solid-js"
import { click } from "../sidecar-core/click.ts"
import { useWatch } from "../sidecar-core/use-watch.tsx"
import { groupPullRequests, olderLabel } from "../scripts/display.ts"
import { pullRequestRef } from "../scripts/links.ts"
import { openPullRequest } from "./browser.ts"
import { PullRequests, type WireList } from "./rpc.ts"
import { watchPullRequests } from "./watch-sidebar.ts"

const STATE_COLOURS = {
  open: "success",
  draft: "warning",
  merged: "info",
  abandoned: "error",
} as const

type Request = WireList["pullRequests"][number]

function PullRequestRow(props: { request: Request }) {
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
    <box
      width="100%"
      flexDirection="column"
      flexShrink={0}
      onMouse={click(() => {
        void openPullRequest(ref.url).catch(() => context.ui.toast.show({
          title: "Could not open pull request", message: ref.url, variant: "error",
        }))
      })}
    >
      <text fg={text().muted} selectable={false} wrapMode="none">
        <span style={{ fg: squareColour() }}>▪</span>
        {/* Avoid bare hash numbers, which can be read as hex colours. */}
        {` PR ${ref.number} · ${state() ?? "checking"}`}
      </text>
      <text width="100%" fg={text().base} selectable={false} wrapMode="word">
        {props.request.title || ref.repository}
      </text>
    </box>
  )
}

function OlderPullRequests(props: { requests: Request[] }) {
  const context = usePlugin()
  const [expanded, setExpanded] = createSignal(false)
  const [hovered, setHovered] = createSignal(false)
  const toggle = () => { setExpanded(value => !value) }
  context.keymap.layer(() => ({
    mode: "global",
    commands: [{
      id: "pullrequests-sidecar.toggle-older",
      title: "Toggle older finished pull requests",
      group: "Pull requests",
      palette: true,
      run: toggle,
    }],
  }))

  return (
    <box flexDirection="column" flexShrink={0}>
      <text
        selectable={false}
        fg={hovered() ? context.theme.text.base : context.theme.text.muted}
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
        onMouse={click(toggle)}
      >
        {olderLabel(props.requests.length, expanded())}
      </text>
      <Show when={expanded()}>
        <For each={props.requests}>{request => <PullRequestRow request={request} />}</For>
      </Show>
    </box>
  )
}

function Sidebar(props: { sessionID: string }) {
  const context = usePlugin()
  const rpc = () => untrack(() => context.client.rpc(PullRequests))
  const [list, setList] = createSignal<WireList>()
  const directory = createMemo(() => context.data.session.get(props.sessionID)?.location.directory)

  useWatch(directory, () => setList(undefined), path => {
    const { sessionID } = props
    return watchPullRequests({
      data: context.data,
      updates: { on: (type, listener) => rpc().events.on(type, listener) },
      sessionID,
      directory: path,
      read: async signal => await rpc().list({ sessionID }, { signal, location: { directory: path } }) as unknown as WireList,
      show: setList,
    })
  })

  const groups = createMemo(() => groupPullRequests(list()?.pullRequests ?? []))

  return (
    <Show when={list()?.pullRequests.length}>
      <box flexDirection="column" flexShrink={0}>
        <text fg={context.theme.text.base}>Pull requests</text>
        <For each={groups().visible}>{request => <PullRequestRow request={request} />}</For>
        <Show when={groups().older.length > 0}>
          <OlderPullRequests requests={groups().older} />
        </Show>
        <Show when={list()?.problem}>
          <text fg={context.theme.text.muted}>{list()?.problem}</text>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "pullrequests-sidecar.tui",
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
