// A single line opens the cached pitch. The dialog shares updates with the sidebar.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { SyntaxStyle, type MouseEvent } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import type { Results, Summary } from "../../jobs/summary/index.ts"
import type { Status } from "./rpc.ts"
import { watchSummary } from "./sidebar.ts"
import { watchTimestamp } from "./timestamp.ts"

function click(action: () => void) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.isDragging) return
    event.stopPropagation()
    action()
  }
}

function Measurements(props: { results: Results }) {
  const context = usePlugin()
  const text = () => context.theme.surface("dialog").text
  return (
    <box gap={1} flexShrink={0}>
      <box>
        <text fg={text().base}><strong>Results</strong></text>
        <Show when={props.results.scope}>
          <text fg={text().muted}>{props.results.scope}</text>
        </Show>
      </box>
      <box>
        <For each={[["Metric", ...props.results.columns], ...props.results.rows]}>
          {(row, index) => (
            <box flexDirection="row" gap={1}>
              <For each={row}>
                {(cell, column) => (
                  <text flexBasis={0} flexGrow={column() === 0 ? 4 : 3} fg={index() === 0 ? text().muted : text().base}>
                    {cell}
                  </text>
                )}
              </For>
            </box>
          )}
        </For>
      </box>
    </box>
  )
}

function MarkdownPitch(props: { content: string }) {
  const context = usePlugin()
  const style = createMemo(() => {
    const { text, markdown } = context.theme.surface("dialog")
    const syntax = SyntaxStyle.fromStyles({
      default: { fg: text.base },
      "markup.strong": { fg: markdown.strong, bold: true },
      "markup.italic": { fg: markdown.emphasis, italic: true },
      "markup.raw": { fg: markdown.code },
      "markup.list": { fg: markdown.listItem },
    }, context.renderer.nativeScene)
    // The last frame can still reference the style after the dialog closes.
    onCleanup(() => void context.renderer.idle().then(() => syntax.destroy()))
    return syntax
  })
  return <markdown syntaxStyle={style()} content={props.content} conceal flexShrink={0} />
}

function PitchText(props: { summary: Summary }) {
  const context = usePlugin()
  return (
    <Show when={props.summary.markdown} fallback={
      <text fg={context.theme.surface("dialog").text.base}>{props.summary.pitch}</text>
    }>
      <MarkdownPitch content={props.summary.pitch} />
    </Show>
  )
}

function Pitch(props: { status: Status, refresh: () => void }) {
  const context = usePlugin()
  const dimensions = useTerminalDimensions()
  const theme = () => context.theme.surface("dialog")
  const [hovered, setHovered] = createSignal(false)
  const [contentHeight, setContentHeight] = createSignal(1)
  const [timestamp, setTimestamp] = createSignal("")
  createEffect(() => {
    if (props.status.summary) onCleanup(watchTimestamp(props.status, setTimestamp))
  })
  const button = () => ({ disabled: props.status.busy, hovered: hovered() })
  // Reserve six rows for the title, actions and gaps, and four for the dialog margins.
  const bodyHeight = () => Math.min(contentHeight(), Math.max(2, dimensions().height - 10))
  return (
    <box paddingX={2} paddingY={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme().text.base}><strong>Elevator pitch</strong></text>
        <text selectable={false} fg={theme().text.muted} onMouseUp={click(() => context.ui.dialog.clear())}>Close · esc</text>
      </box>
      <scrollbox height={bodyHeight()} scrollX={false}>
        <box gap={1} flexShrink={0} onSizeChange={function () { setContentHeight(this.height) }}>
          <Show when={props.status.summary} fallback={
            <text fg={theme().text.muted}>
              {props.status.busy ? "Writing the pitch…" : "Send a message or click Refresh to create a summary."}
            </text>
          }>
            {(summary: () => Summary) => (
              <box gap={1} flexShrink={0}>
                <box flexShrink={0}>
                  <text fg={theme().text.base}><strong>{summary().headline}</strong></text>
                  <text fg={theme().text.muted}>{timestamp()}</text>
                </box>
                <PitchText summary={summary()} />
                <Show when={summary().results}>
                  {(results: () => Results) => <Measurements results={results()} />}
                </Show>
              </box>
            )}
          </Show>
          <Show when={!props.status.busy && props.status.problem}>
            <text fg={theme().text.feedback.warning.base}>{props.status.problem}</text>
          </Show>
        </box>
      </scrollbox>
      <box flexDirection="row" gap={1} justifyContent="space-between">
        <text fg={theme().text.muted} flexShrink={1} wrapMode="none" truncate>
          {props.status.model} · {props.status.effort ?? "default effort"}
        </text>
        <box
          flexShrink={0}
          paddingX={1}
          backgroundColor={theme().background.action.primary.state(button())}
          onMouseOver={() => setHovered(true)}
          onMouseOut={() => setHovered(false)}
          onMouseUp={click(props.refresh)}
        >
          <text selectable={false} fg={theme().text.action.primary.state(button())}>
            {props.status.busy ? "Refreshing…" : "Refresh"}
          </text>
        </box>
      </box>
    </box>
  )
}

function Sidebar(props: { sessionID: string }) {
  const context = usePlugin()
  const directory = createMemo(() => context.data.session.get(props.sessionID)?.location.directory)
  const [status, setStatus] = createSignal<Status>()
  const [hovered, setHovered] = createSignal(false)
  let watch: ReturnType<typeof watchSummary> | undefined

  createEffect(() => {
    const sessionID = props.sessionID
    const path = directory()
    setStatus(undefined)
    if (!path) return
    watch = watchSummary(context, sessionID, { directory: path }, setStatus)
    onCleanup(watch.dispose)
  })

  function showPitch() {
    watch?.open(() =>
      <Show when={status()}>{(value: () => Status) => <Pitch status={value()} refresh={() => void watch?.refresh()} />}</Show>,
    )
  }

  return (
    <Show when={status()}>
      {(value: () => Status) => (
        <box
          flexDirection="row"
          height={1}
          flexShrink={0}
          onMouseUp={click(showPitch)}
          onMouseOver={() => setHovered(true)}
          onMouseOut={() => setHovered(false)}
          backgroundColor={hovered() ? context.theme.background.raised.high : undefined}
        >
          <text selectable={false} fg={context.theme.text.base} flexGrow={1} flexShrink={1} wrapMode="none" truncate>
            {value().summary?.headline ?? (value().busy ? "Summarising…" : "Session summary")}
          </text>
          <text selectable={false} fg={context.theme.text.muted} flexShrink={0}> ›</text>
        </box>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "summary-sidecar.tui",
  setup(context) {
    return context.ui.slot({
      prepend: "sidebar.content",
      render: ({ sessionID }) => <Sidebar sessionID={sessionID} />,
    })
  },
})
