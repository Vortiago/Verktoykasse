// The sidebar half. One component in the `sidebar.content` slot shows the session's task list. It
// asks the server for the list, so it works against a remote server.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { ErrorBoundary, For, Show, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import { TasklistSidecar, type WireList, type WireTask } from "./rpc.ts"
import { sidebarTasks, taskListKey } from "./sidebar.ts"

const MARK: Record<WireTask["status"], string> = {
  pending: "⬜",
  in_progress: "🔄",
  blocked: "🚫",
  waiting: "⏳",
  completed: "✅",
}

function TaskRows(props: { tasks: WireTask[] }) {
  const context = usePlugin()
  return (
    <For each={props.tasks}>
      {(task) => (
        <text fg={task.status === "completed" ? context.theme.text.muted : context.theme.text.base} wrapMode="none">
          {MARK[task.status] ?? "·"} {task.subject}
        </text>
      )}
    </For>
  )
}

function OlderTasks(props: { tasks: WireTask[] }) {
  const context = usePlugin()
  const [expanded, setExpanded] = createSignal(false)
  const [hovered, setHovered] = createSignal(false)
  let pressed = false
  const toggle = () => { setExpanded(value => !value) }
  context.keymap.layer(() => ({
    mode: "global",
    commands: [{
      id: "tasklist-sidecar.toggle-older",
      title: "Toggle older completed tasks",
      group: "Tasks",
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
        onMouseDown={event => { pressed = event.button === 0 }}
        onMouseDrag={() => { pressed = false }}
        onMouseUp={event => {
          if (!pressed || event.button !== 0 || event.isDragging) return
          pressed = false
          event.stopPropagation()
          toggle()
        }}
      >
        {expanded() ? "▾" : "▸"} {props.tasks.length} older completed {props.tasks.length === 1 ? "task" : "tasks"}
      </text>
      <Show when={expanded()}>
        <TaskRows tasks={props.tasks} />
      </Show>
    </box>
  )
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
  const groups = createMemo(() => sidebarTasks(list()?.tasks ?? []))
  const listKey = createMemo(on(list, taskListKey))

  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={muted()}>Tasks</text>
      <ErrorBoundary fallback={() => <text fg={muted()}>Task list failed to render.</text>}>
        <Show when={list()?.tasks.length} fallback={<text fg={muted()}>No tasks</text>}>
          <TaskRows tasks={groups().visible} />
          <Show when={groups().older.length > 0 && listKey()} keyed>
            <OlderTasks tasks={groups().older} />
          </Show>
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
      render: slot => (
        <Show when={slot.sessionID} keyed>
          {(sessionID: string) => <Tasks sessionID={sessionID} />}
        </Show>
      ),
    })
  },
})
