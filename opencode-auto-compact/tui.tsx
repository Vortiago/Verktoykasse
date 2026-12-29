// The server sends changes. Only the visible countdown ticks locally.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { contextSize } from "./core/limits.js"
import { isSameModel } from "./core/settings.js"
import { modelColumns, modelGroups, rows, type ModelLimits, type Native, type Status } from "./core/sidebar.js"
import { openModels } from "./dialog.ts"
import { Compaction, sessionStatus } from "./rpc.ts"
import { click } from "./sidecar-core/click.ts"
import { DialogHeader, fitContent } from "./sidecar-core/dialog-frame.tsx"
import { watchEvents, watchSession } from "./sidecar-core/watch.ts"

function Models(props: { sessionID: string, models?: ModelLimits[] | null, native: Native }) {
  const context = usePlugin()
  const text = () => context.theme.surface("dialog").text
  const [width, setWidth] = createSignal(0)
  const groups = createMemo(() => modelGroups(props.models ?? [], context.data.session.get(props.sessionID)?.model, props.native))
  // Reserve four cells for the padding and two for the scrollbar.
  const columns = createMemo(() => modelColumns(groups(), width() - 6))
  // Leave room for the title, headings, footer and the host's dialog margins.
  const body = fitContent(11)
  const message = () => props.models === null ? "Could not load model limits."
    : props.models ? "No models available." : "Loading model limits…"
  return (
    <box paddingX={2} paddingY={1} gap={1} onSizeChange={function () { setWidth(this.width) }}>
      <DialogHeader text={text()} close={() => context.ui.dialog.clear()}><strong>Compaction by model</strong></DialogHeader>
      <Show when={groups().length > 0} fallback={<text fg={text().muted}>{message()}</text>}>
        <box>
          <Show when={columns().header}>
            <text fg={text().muted}>{columns().header}</text>
          </Show>
          <scrollbox height={body.height()} scrollX={false} focused>
            <box gap={1} flexShrink={0} onSizeChange={body.measure}>
              <For each={groups()}>
                {group => (
                  <box flexShrink={0}>
                    <box flexDirection={columns().header ? "row" : "column"}>
                      <text width={columns().providerWidth || "100%"} fg={text().base}><strong>{group.provider}</strong></text>
                      <text fg={text().base}>{columns().format(group.values)}</text>
                    </box>
                    <text paddingLeft={2} fg={text().muted}>
                      <Show when={group.current}>
                        <span style={{ fg: text().feedback.success.base }}>● {group.current}</span>{group.names.length ? ", " : ""}
                      </Show>
                      {group.names.join(", ")}
                    </text>
                    <Show when={group.waitForSubagents}>
                      <text paddingLeft={2} fg={text().muted}>Waits for subagents</text>
                    </Show>
                  </box>
                )}
              </For>
            </box>
          </scrollbox>
        </box>
        <text fg={text().muted}>● Current model  ·  Safety net is an estimate  ·  ↑↓ Scroll</text>
      </Show>
    </box>
  )
}

function Meter(props: { progress: number }) {
  const context = usePlugin()
  const feedback = context.theme.text.feedback
  const colour = () => props.progress >= 0.9 ? feedback.error : props.progress >= 0.7 ? feedback.warning : feedback.success
  const filled = () => Math.floor(props.progress * 10)
  return (
    <text selectable={false} fg={context.theme.text.faint}>
      <span style={{ fg: colour().base }}>{"█".repeat(filled())}</span>{"░".repeat(10 - filled())}
    </text>
  )
}

function Panel(props: { sessionID: string }) {
  const context = usePlugin()
  const rpc = context.client.rpc(Compaction)
  const [state, setState] = createSignal<Status>()
  const [native, setNative] = createSignal<Native>({}, {
    equals: (a, b) => a.auto === b.auto && a.buffer === b.buffer,
  })
  const [now, setNow] = createSignal(Date.now())
  const [hovered, setHovered] = createSignal(false)
  const directory = createMemo(() => context.data.session.get(props.sessionID)?.location.directory)
  let closeModels: (() => void) | undefined

  function showModels() {
    const sessionID = props.sessionID
    const path = directory()
    if (!path || !state()) return
    const [models, setModels] = createSignal<ModelLimits[] | null>()
    closeModels = openModels(context, { sessionID, directory: path },
      () => <Models sessionID={sessionID} models={models()} native={native()} />, setModels)
  }

  createEffect(() => {
    const sessionID = props.sessionID
    const location = directory()
    setState(undefined)
    if (!location) return
    const watch = watchSession({
      data: context.data,
      events: ["model.updated"],
      updates: rpc.events,
      sessionID,
      directory: location,
      read: () => sessionStatus(rpc, sessionID, location),
      show: status => setState(status.limit ? status : undefined),
      // A disconnected server cannot confirm that the timer is still active.
      lost: () => setState(undefined),
    })
    onCleanup(watch.dispose)
  })

  const visible = createMemo(() => Boolean(state()))
  createEffect(() => {
    if (!visible() || !directory()) return
    onCleanup(() => {
      closeModels?.()
      closeModels = undefined
    })
  })

  createEffect(() => {
    const location = { directory: directory() }
    if (!visible()) return
    const watch = watchEvents({
      data: context.data,
      events: ["config.updated", "server.connected"],
      async read() {
        const options: Native = {}
        for (const entry of await context.client.config.get({ location })) {
          if (entry.type === "document") Object.assign(options, entry.info.compaction)
        }
        return options
      },
      show: setNative,
      // Older servers may only support the default estimate.
      lost: () => setNative({}),
    })
    onCleanup(watch.dispose)
  })

  createEffect(() => {
    if (!state()?.idleAt) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })

  // A session opened after a server reload can already have a measured response.
  function measured(status: Status) {
    if (status.size !== undefined) return status
    const model = context.data.session.get(props.sessionID)?.model
    const messages = context.data.session.message.list(props.sessionID)
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.type === "compaction" && message.status === "completed") break
      if (message.type !== "assistant" || !message.tokens) continue
      if (model && !isSameModel(message.model, model)) break
      const { input, cache } = message.tokens
      if (input + cache.read + cache.write > 0) return { ...status, size: contextSize(message.tokens) }
    }
    return status
  }

  return (
    <Show when={state()}>
      {(status: () => Status) => (
        <box
          flexDirection="column"
          onMouse={click(showModels)}
          onMouseOver={() => setHovered(true)}
          onMouseOut={() => setHovered(false)}
          backgroundColor={hovered() ? context.theme.background.raised.high : undefined}
        >
          <box flexDirection="row" justifyContent="space-between">
            <text selectable={false} fg={context.theme.text.muted}>Compaction</text>
            <text selectable={false} fg={hovered() ? context.theme.text.base : context.theme.text.muted}>Models ›</text>
          </box>
          <For each={rows(measured(status()), native(), context.data.session.status(props.sessionID) === "running", now())}>
            {(row) => (
              <box flexDirection="row" justifyContent="space-between">
                <text selectable={false} fg={context.theme.text.base}>{row.label.padEnd(10)}</text>
                <Show when={row.progress !== undefined}>
                  <Meter progress={row.progress ?? 0} />
                </Show>
                <text selectable={false} fg={row.progress === undefined ? context.theme.text.muted : context.theme.text.base}>
                  {row.value.padStart(10)}
                </text>
              </box>
            )}
          </For>
        </box>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "auto-compact.tui",
  setup(context) {
    return context.ui.slot({
      append: "sidebar.content",
      render: ({ sessionID }) => <Panel sessionID={sessionID} />,
    })
  },
})
