// The sidebar lists the coordinator's workers. The session panel shows their saved tasks and summaries.
import { basename } from "node:path"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import type { MouseEvent } from "@opentui/core"
import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { isResolved, progress, resolutionAction, taskLabels, watchWorkers, type Worker } from "./sidebar.ts"
import { setResolution } from "./threads.ts"

const panelName = "ocbox.workers"

function click(action: () => void) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.isDragging) return
    event.stopPropagation()
    action()
  }
}

function useWorkers(sessionID: () => string) {
  const [workers, setWorkers] = createSignal<Worker[] | null | undefined>(null)
  const [revision, setRevision] = createSignal(0)
  createEffect(() => {
    const id = sessionID()
    setWorkers(null)
    createEffect(() => {
      revision()
      onCleanup(watchWorkers(id, setWorkers))
    })
  })
  return { workers, refresh: () => setRevision(value => value + 1) }
}

function title(worker: Worker) {
  return worker.headline || basename(worker.project) || worker.worker
}

function Status(props: { worker: Worker }) {
  const context = usePlugin()
  function colour() {
    const { text } = context.theme
    if (isResolved(props.worker)) return text.muted
    if (props.worker.activity === "failed") return text.feedback.error.base
    if (props.worker.activity === "permission") return text.feedback.warning.base
    if (props.worker.tasks.some(task => task.status === "blocked")) return text.feedback.warning.base
    return text.muted
  }
  return <text selectable={false} fg={colour()} wrapMode="none" truncate>{progress(props.worker)}</text>
}

function Row(props: { worker: Worker, open: (worker: string) => void }) {
  const context = usePlugin()
  const [hovered, setHovered] = createSignal(false)
  return (
    <box
      flexShrink={0}
      onMouseUp={click(() => props.open(props.worker.worker))}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      backgroundColor={hovered() ? context.theme.background.raised.high : undefined}
    >
      <text selectable={false} fg={context.theme.text.base} wrapMode="none" truncate>
        {props.worker.worker.slice(6)} · {title(props.worker)}
      </text>
      <Status worker={props.worker} />
    </box>
  )
}

function Sidebar(props: { sessionID: string, open: (worker?: string) => void }) {
  const context = usePlugin()
  const { workers } = useWorkers(() => props.sessionID)
  function heading() {
    const list = workers()
    if (list === undefined) return "Workers unavailable"
    return `Workers · ${list?.length ?? "…"}`
  }
  return (
    <box flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between" onMouseUp={click(() => props.open())}>
        <text selectable={false} fg={context.theme.text.base}>{heading()}</text>
        <text selectable={false} fg={context.theme.text.muted}>/workers</text>
      </box>
      <Index each={workers()}>{worker => <Row worker={worker()} open={props.open} />}</Index>
    </box>
  )
}

function Details(props: { worker: Worker }) {
  const context = usePlugin()
  const text = () => context.theme.text
  return (
    <box flexShrink={0} gap={1}>
      <box>
        <text fg={text().base}><strong>{title(props.worker)}</strong></text>
        <Status worker={props.worker} />
        <text fg={text().muted}>{props.worker.worker} · {props.worker.status}</text>
        <text fg={text().muted}>{props.worker.session}</text>
        <text fg={text().muted}>{context.ui.format.path(props.worker.project)} · {props.worker.model || "No model"}</text>
      </box>
      <Show when={props.worker.pitch}>
        <text fg={text().base}>{props.worker.pitch}</text>
      </Show>
      <Show when={props.worker.measurements}>
        <text fg={text().base}>{props.worker.measurements}</text>
      </Show>
      <Show when={props.worker.tasks.length}>
        <box>
          <For each={props.worker.tasks}>
            {task => (
              <text fg={task.status === "completed" ? text().muted : text().base}>
                {taskLabels[task.status]} · {task.subject}
              </text>
            )}
          </For>
        </box>
      </Show>
      <Show when={!props.worker.pitch && !props.worker.measurements && !props.worker.tasks.length}>
        <text fg={text().muted}>No sidecar output available.</text>
      </Show>
    </box>
  )
}

function Panel(props: { panel: PanelInput, first?: string }) {
  const context = usePlugin()
  const { workers, refresh } = useWorkers(() => props.panel.sessionID)
  const ordered = createMemo(() => (workers() ?? []).toSorted((a, b) =>
    Number(b.worker === props.first) - Number(a.worker === props.first)))
  const options = createMemo(() => ordered().flatMap(worker => {
    const action = resolutionAction(worker)
    if (!action) return []
    const label = action === "resolve" ? "Resolve" : "Reopen"
    return [{ title: `${label} · ${worker.worker.slice(6)} · ${title(worker)}`, value: { worker, action } }]
  }))
  const [saving, setSaving] = createSignal(false)
  async function chooseAssignment() {
    if (saving() || !options().length) return
    const sessionID = props.panel.sessionID
    const choice = await context.ui.dialog.select({ title: "Resolve or reopen an assignment", options: options() })
    if (!choice || sessionID !== props.panel.sessionID) return
    setSaving(true)
    try {
      await setResolution({ sessionID }, choice.worker, choice.action)
    } catch (error) {
      context.ui.toast.show({ variant: "error", message: error instanceof Error ? error.message : "Could not update assignment" })
    } finally {
      setSaving(false)
      refresh()
    }
  }
  context.keymap.layer(() => ({ commands: [
    { bind: "escape", run: props.panel.close },
    { bind: "r", run: chooseAssignment },
  ] }))
  return (
    <box flexGrow={1} paddingX={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={context.theme.text.base}><strong>Container sessions</strong></text>
        <text selectable={false} fg={context.theme.text.muted} onMouseUp={click(props.panel.close)}>Close · esc</text>
      </box>
      <Show when={options().length}>
        <text selectable={false} fg={context.theme.text.base} onMouseUp={click(chooseAssignment)}>
          {saving() ? "Saving…" : "Resolve or reopen · r"}
        </text>
      </Show>
      <Show when={!ordered().length}>
        <text fg={context.theme.text.muted}>
          {workers() === null ? "Reading workers…" : workers() ? "No workers for this session." : "Workers unavailable."}
        </text>
      </Show>
      <scrollbox flexGrow={1} scrollX={false} focused={props.panel.focused}>
        <box flexShrink={0} gap={1}>
          <Index each={ordered()}>{worker => <Details worker={worker()} />}</Index>
        </box>
      </scrollbox>
    </box>
  )
}

export default Plugin.define({
  id: "ocbox.tui",
  setup(context) {
    const [first, setFirst] = createSignal<string>()
    function open(worker?: string) {
      setFirst(worker)
      context.ui.panel.open(panelName)
    }
    context.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: panelName, title: "Show container sessions", group: "ocbox", palette: true,
        slash: { name: "workers" }, enabled: () => context.ui.router.current().type === "session",
        run: () => open(),
      }],
    }))
    const sidebar = context.ui.slot({
      prepend: "sidebar.content",
      render: input => (
        <Show when={context.ui.panel.current()?.sessionID !== input.sessionID}>
          <Sidebar sessionID={input.sessionID} open={open} />
        </Show>
      ),
    })
    const panel = context.ui.slot({
      append: "session.panel",
      render: input => (
        <Show when={input.name === panelName}>
          <Panel panel={input} first={first()} />
        </Show>
      ),
    })
    return () => {
      sidebar()
      panel()
    }
  },
})
