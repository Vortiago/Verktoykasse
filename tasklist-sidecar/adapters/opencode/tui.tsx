// The sidebar half. One component in the `sidebar.content` slot shows the session's task list. It
// asks the server for the list, so it works against a remote server.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { ErrorBoundary, For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { TasklistSidecar, type WireList, type WireTask } from "./rpc.ts"

const MARK: Record<WireTask["status"], string> = {
  pending: "⬜",
  in_progress: "🔄",
  blocked: "🚫",
  waiting: "⏳",
  completed: "✅",
}

function Tasks(props: { readonly sessionID: string }) {
  const context = usePlugin()
  const rpc = context.client.rpc(TasklistSidecar)
  const [list, setList] = createSignal<WireList>()

  const refresh = async () => {
    try {
      setList((await rpc.list({ sessionID: props.sessionID })) as WireList)
    } catch {
      // The server half may be absent, or the server may be down. Keep the last list.
    }
  }

  let stop: (() => void) | undefined
  // Read on connect, then follow the server's `updated` event. A reconnect replaces the listener.
  const watch = () => {
    stop?.()
    void refresh()
    stop = rpc.events.on("updated", (event) => {
      if (event.data.sessionID === props.sessionID) void refresh()
    })
  }

  onMount(() => {
    watch()
    const off = context.data.on("server.connected", watch)
    onCleanup(() => {
      off()
      stop?.()
    })
  })

  const muted = () => context.theme.text.muted
  const color = (task: WireTask) => (task.status === "completed" ? muted() : context.theme.text.base)

  return (
    <box flexDirection="column">
      <text fg={muted()}>Tasks</text>
      <ErrorBoundary fallback={() => <text fg={muted()}>Task list failed to render.</text>}>
        <Show when={list()?.tasks.length} fallback={<text fg={muted()}>No tasks</text>}>
          <For each={list()?.tasks}>
            {(task) => (
              <text fg={color(task)} wrapMode="none">
                {MARK[task.status] ?? "·"} {task.subject}
              </text>
            )}
          </For>
        </Show>
        <Show when={list()?.problem}>
          <text fg={muted()}>Sidecar failed: {list()?.problem}</text>
        </Show>
        <Show when={list()?.model}>
          <text fg={muted()} wrapMode="none">
            {list()?.model} · {list()?.effort ?? "default effort"}
          </text>
        </Show>
      </ErrorBoundary>
    </box>
  )
}

export default Plugin.define({
  id: "tasklist-sidecar.tui",
  setup(context) {
    return context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => <Tasks sessionID={sessionID} />,
    })
  },
})
