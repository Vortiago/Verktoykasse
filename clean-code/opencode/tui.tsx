// The prompt footer opens a read-only view of the current Build session's review.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { MouseEvent } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import type { Status } from "./rpc.ts"
import { label, warning, watchReview } from "./status-line.ts"

const description: Record<Status["state"], string> = {
  idle: "Ready. Reviews start after Build finishes a request with eligible code changes.",
  pending: "Waiting for Build and its background tasks to finish. The reviewer then checks which edits qualify.",
  running: "Reviewing the added lines…",
  clean: "No findings in the reviewed lines.",
  findings: "Review complete.",
  local: "Only the local comment check ran. Model review starts at ten added lines.",
  baseline: "The plugin could not record the original files. It skipped this review.",
  failed: "The review or delivery failed.",
  timeout: "The model review timed out.",
  overdue: "The review exceeded its time budget. No result is available yet.",
  invalid: "The reviewer did not return a usable verdict.",
  partial: "The model saw only part of the changes or returned findings that could not be verified.",
  cancelled: "The session or files changed. The plugin cancelled this review.",
}

function click(action: () => void) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.isDragging) return
    event.stopPropagation()
    action()
  }
}

function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "�")
}

function Details(props: { status: Status }) {
  const context = usePlugin()
  const dimensions = useTerminalDimensions()
  const text = () => context.theme.surface("dialog").text
  const [height, setHeight] = createSignal(1)
  // Reserve space for the title, dialog margins and gaps on small terminals.
  const bodyHeight = () => Math.min(height(), Math.max(2, dimensions().height - 8))
  return (
    <box paddingX={2} paddingY={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={text().base}><strong>Clean-code review</strong></text>
        <text fg={text().muted} selectable={false} onMouseUp={click(() => context.ui.dialog.clear())}>Close · esc</text>
      </box>
      <scrollbox height={bodyHeight()} scrollX={false}>
        <box flexShrink={0} gap={1} onSizeChange={function () { setHeight(this.height) }}>
          <box>
            <text fg={warning(props.status.state) ? text().feedback.warning.base : text().base}>
              {description[props.status.state]}
            </text>
            <text fg={text().muted}>
              Model: {plain(props.status.model)}
              {props.status.durationMs > 0 ? ` · ${(props.status.durationMs / 1000).toFixed(1)} s` : ""}
            </text>
          </box>
          <Show when={props.status.findings.length}>
            <box gap={1}>
              <text fg={text().base}><strong>Sent to Build for verification</strong></text>
              <For each={props.status.findings}>
                {item => (
                  <box>
                    <text fg={text().base}><strong>{plain(item.path)}:{item.line}</strong> · {plain(item.rule)}</text>
                    <text fg={text().base}>{plain(item.reason)}</text>
                    <text fg={text().muted}>Suggested fix: {plain(item.fix)}</text>
                  </box>
                )}
              </For>
            </box>
          </Show>
          <Show when={props.status.files.length}>
            <box>
              <text fg={text().base}><strong>Files in review ({props.status.files.length})</strong></text>
              <For each={props.status.files}>{path => <text fg={text().muted}>{plain(path)}</text>}</For>
            </box>
          </Show>
        </box>
      </scrollbox>
    </box>
  )
}

function Indicator(props: { sessionID?: string }) {
  const context = usePlugin()
  const dimensions = useTerminalDimensions()
  const [status, setStatus] = createSignal<Status>()
  const [hovered, setHovered] = createSignal(false)
  const directory = createMemo(() => {
    if (!props.sessionID) return (context.location ?? context.data.location.default()).directory
    const session = context.data.session.get(props.sessionID)
    if (session?.agent === "build" && !session.parentID && !session.revert) return session.location.directory
  })
  let watch: ReturnType<typeof watchReview> | undefined

  createEffect(() => {
    const path = directory()
    setStatus(undefined)
    if (!path) return
    watch = watchReview(context, props.sessionID, { directory: path }, setStatus)
    onCleanup(watch.dispose)
  })

  function open() {
    watch?.open(() => <Show when={status()}>{(value: () => Status) => <Details status={value()} />}</Show>)
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: [{
      id: "clean-code-review.status", title: "Show clean-code review", palette: true,
      enabled: () => !!status(), run: open,
    }],
  }))

  const colour = () => {
    const text = context.theme.text
    const current = status()
    if (!current || hovered()) return text.base
    if (warning(current.state) || current.findings.length) return text.feedback.warning.base
    if (current.state === "clean") return text.feedback.success.base
    return current.state === "pending" || current.state === "running" ? text.base : text.muted
  }
  return (
    <Show when={status()}>
      {(value: () => Status) => (
        <text
          fg={colour()} selectable={false} wrapMode="none" flexShrink={value().state === "pending" ? 0 : 1}
          onMouseOver={() => setHovered(true)} onMouseOut={() => setHovered(false)} onMouseUp={click(open)}
        >{label(value(), dimensions().width)}</text>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "clean-code-review.tui",
  setup(context) {
    return context.ui.slot({
      append: "prompt.footer.status",
      render: footer => <Indicator sessionID={footer.sessionID} />,
    })
  },
})
