// The sidebar half. One component in the `sidebar.content` slot shows the session's task list. It
// asks the server for the list, so it works against a remote server.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { ErrorBoundary, For, Show, createMemo, createSignal, on } from "solid-js"
import { click } from "../sidecar-core/click.ts"
import { OlderRows } from "../sidecar-core/older-rows.tsx"
import { modelLabel } from "../sidecar-core/settings.js"
import { useWatch } from "../sidecar-core/use-watch.tsx"
import { groupTasks, MARKS, olderLabel } from "../jobs/tasklist/display.js"
import { isOpen } from "../jobs/tasklist/tasks.js"
import type { WireTask } from "./rpc.ts"
import { taskListKey, watchTasks, type TaskView } from "./sidebar.ts"

function TaskButton(props: { label: string, busyLabel: string, busy?: boolean, disabled: boolean, run: () => void }) {
  const context = usePlugin()
  const [hovered, setHovered] = createSignal(false)
  const state = () => ({ disabled: props.disabled, hovered: hovered() })
  // Keep both click targets in place when a label changes. Leave one column on each side.
  const width = Math.max(props.label.length, props.busyLabel.length) + 2
  return (
    <box
      flexShrink={0}
      width={width}
      alignItems="center"
      backgroundColor={context.theme.background.action.secondary.state(state())}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouse={click(() => { if (!props.disabled) props.run() })}
    >
      <text selectable={false} wrapMode="none" fg={context.theme.text.action.secondary.state(state())}>
        {props.busy ? props.busyLabel : props.label}
      </text>
    </box>
  )
}

function TaskRows(props: { tasks: WireTask[] }) {
  const context = usePlugin()
  return (
    <For each={props.tasks}>
      {(task) => (
        <text fg={task.status === "completed" ? context.theme.text.muted : context.theme.text.base} wrapMode="none">
          {MARKS[task.status] ?? "·"} {task.subject}
        </text>
      )}
    </For>
  )
}

function Tasks(props: { readonly sessionID: string }) {
  const context = usePlugin()
  const [list, setList] = createSignal<TaskView>()
  const directory = createMemo(() => {
    const session = context.data.session.get(props.sessionID)
    if (session && !session.parentID && session.time.archived === undefined) return session.location.directory
  })
  const watch = useWatch(directory, () => setList(undefined),
    path => watchTasks(context, props.sessionID, { directory: path }, setList))
  const canRefresh = () => Boolean(list() && !list()?.refreshing)
  const canSend = () => Boolean(list()?.tasks.some(isOpen) && !list()?.sending)
  const refresh = () => void watch()?.refresh()
  const sendOpen = () => void watch()?.sendOpen()
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      { id: "tasklist-sidecar.refresh", title: "Refresh task list", group: "Tasks", palette: true, enabled: canRefresh, run: refresh },
      { id: "tasklist-sidecar.send-open", title: "Send open tasks to main agent", group: "Tasks", palette: true, enabled: canSend, run: sendOpen },
    ],
  }))

  const muted = () => context.theme.text.muted
  const groups = createMemo(() => groupTasks(list()?.tasks ?? []))
  const listKey = createMemo(on(list, taskListKey))

  return (
    <box flexDirection="column" flexShrink={0}>
      <box flexDirection="row" gap={1} flexShrink={0}>
        <text fg={muted()} flexGrow={1} wrapMode="none">Tasks</text>
        <Show when={list()}>
          <TaskButton label="Refresh" busyLabel="Refreshing…" busy={list()?.refreshing} disabled={!canRefresh()} run={refresh} />
          <TaskButton label="Send open tasks" busyLabel="Sending…" busy={list()?.sending} disabled={!canSend()} run={sendOpen} />
        </Show>
      </box>
      <ErrorBoundary fallback={() => <text fg={muted()}>Task list failed to render.</text>}>
        <Show when={list()?.tasks.length} fallback={<text fg={muted()}>No tasks</text>}>
          <TaskRows tasks={groups().visible} />
          <Show when={groups().older.length > 0 && listKey()} keyed>
            <OlderRows
              command={{ id: "tasklist-sidecar.toggle-older", title: "Toggle older completed tasks", group: "Tasks" }}
              label={isExpanded => olderLabel(groups().older.length, isExpanded)}
            >
              <TaskRows tasks={groups().older} />
            </OlderRows>
          </Show>
        </Show>
        <Show when={list()?.problem}>
          <text fg={muted()}>Sidecar failed: {list()?.problem}</text>
        </Show>
        <Show when={list()}>
          {(current: () => TaskView) => (
            <box flexDirection="row">
              <text fg={muted()} flexShrink={1} wrapMode="none" truncate>{modelLabel(current())}</text>
              <Show when={current().updating}><text fg={muted()} flexShrink={0}> · updating</text></Show>
            </box>
          )}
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
