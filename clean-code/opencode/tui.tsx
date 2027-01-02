// The prompt footer opens a read-only view of the current session's review.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { MouseEvent } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { plain, type HistoryEntry, type Status } from "./rpc.ts"
import { MAX_FINDINGS, MAX_LOOKUPS, MAX_ROUNDS, MIN_ADDED_LINES } from "./limits.ts"
import { actualModel, attemptLabel, configuredModels, historyModel, modelWait } from "./model-lines.ts"
import { coverage, elapsed, explanation, headline, historyLine, historySummary, lastResult } from "./review-summary.ts"
import { countLabel, label, warning, watchReview } from "./status-line.ts"

function click(action: () => void) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.isDragging) return
    event.stopPropagation()
    action()
  }
}

type Review = { status: Status, sessionID?: string }

function useDialogText() {
  const context = usePlugin()
  return () => context.theme.surface("dialog").text
}

function tone({ state, findings }: Status) {
  if (warning(state) || findings.length) return "warning"
  return state === "clean" ? "success" : "info"
}

function Header(props: Review & { scrollable: boolean }) {
  const context = usePlugin()
  const text = useDialogText()
  const agent = () => props.sessionID && context.data.session.get(props.sessionID)?.agent
  return (
    <box flexShrink={0}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={text().base} flexShrink={1} wrapMode="none" truncate>
          <strong>Clean-code review</strong>
          <Show when={agent()}>{(name: () => string) => ` · ${plain(name())}`}</Show>
        </text>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Show when={props.scrollable}><text fg={text().muted}>↑↓ Scroll</text></Show>
          <text fg={text().muted} selectable={false} onMouseUp={click(() => context.ui.dialog.clear())}>Close · esc</text>
        </box>
      </box>
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <text fg={text().feedback[tone(props.status)].base} flexShrink={1}><strong>● {headline(props.status)}</strong></text>
        <Show when={props.status.durationMs > 0}>
          <text fg={text().muted} flexShrink={0}>Elapsed: {elapsed(props.status.durationMs)}</text>
        </Show>
      </box>
    </box>
  )
}

function Overview(props: Review) {
  const text = useDialogText()
  return (
    <box border={["left"]} borderColor={text().feedback[tone(props.status)].base} paddingLeft={1}>
      <text fg={text().base}>{props.sessionID ? explanation(props.status) : "Open a session to see its reviews."}</text>
      <Show when={coverage(props.status)}>
        {(summary: () => string) => <text fg={text().muted}>{summary()}</text>}
      </Show>
      <Show when={actualModel(props.status)}>
        {(model: () => string) => <text fg={text().base}><strong>{model()}</strong></text>}
      </Show>
      <Show when={modelWait(props.status)}>
        {(wait: () => string) => <text fg={text().muted}>{wait()}</text>}
      </Show>
      <Show when={lastResult(props.status)}>
        {(last: () => string) => <text fg={text().muted}>{last()}</text>}
      </Show>
    </box>
  )
}

function Findings(props: Review) {
  const text = useDialogText()
  return (
    <box gap={1}>
      <text fg={text().base}><strong>Sent to the agent for verification</strong></text>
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
  )
}

function ReviewPolicy() {
  const text = useDialogText()
  return (
    <box>
      <text fg={text().base}><strong>What gets checked</strong></text>
      <text fg={text().muted}>Local: long comments in eligible code additions, including shell edits.</text>
      <text fg={text().muted}>Model review starts at {MIN_ADDED_LINES} added lines. Discussion alone makes no call.</text>
      <text fg={text().muted}>Per review: up to {MAX_ROUNDS} rounds · {MAX_LOOKUPS} lookups · {MAX_FINDINGS} findings</text>
    </box>
  )
}

function Models(props: Review) {
  const text = useDialogText()
  return (
    <box gap={1}>
      <box>
        <text fg={text().muted}>
          <span style={{ fg: text().base }}><strong>Model route</strong></span>
          {(props.status.route?.length ?? 0) > 1 ? "  ·  Switch only on a model timeout" : ""}
        </text>
        <For each={configuredModels(props.status)}>{line => <text fg={text().muted}>{line}</text>}</For>
      </box>
      <Show when={props.status.attempts?.length}>
        <box>
          <text fg={text().base}><strong>Attempts</strong></text>
          <For each={props.status.attempts}>
            {(item, index) => (
              <text fg={text().muted}>
                <span style={{ fg: text().base }}>{index() + 1}{"  "}</span>{attemptLabel(item)}
              </text>
            )}
          </For>
        </box>
      </Show>
    </box>
  )
}

function Files(props: Review) {
  const text = useDialogText()
  return (
    <box>
      <text fg={text().base}><strong>Files in review ({props.status.files.length})</strong></text>
      <For each={props.status.files}>
        {path => (
          <text fg={text().base}>
            <Show when={props.status.additions?.[path]}>
              {(count: () => number) => <span style={{ fg: text().feedback.info.base }}>+{count()}{"  "}</span>}
            </Show>
            {plain(path)}
          </text>
        )}
      </For>
    </box>
  )
}

function History(props: { entries: HistoryEntry[], unavailable?: boolean }) {
  const text = useDialogText()
  return (
    <box>
      <text fg={text().base}>
        <strong>Review history (UTC)</strong>
        {props.entries.length ? `  ·  ${countLabel(props.entries.length, "result")}` : ""}
      </text>
      <Show when={props.entries.length}>
        <text fg={text().muted}>{historySummary(props.entries)}</text>
      </Show>
      <Show when={props.unavailable}>
        <text fg={text().feedback.warning.base}>Review history may be incomplete.</text>
      </Show>
      <Show when={!props.unavailable && !props.entries.length}>
        <text fg={text().muted}>No reviews recorded yet.</text>
      </Show>
      <For each={props.entries}>
        {entry => (
          <box>
            <text fg={warning(entry.state) ? text().feedback.warning.base : text().base}>{historyLine(entry)}</text>
            <text fg={text().muted}>
              {historyModel(entry)} · {countLabel(entry.modelCalls, "model call")}
              {entry.lookups === undefined ? "" : ` · ${countLabel(entry.lookups, "lookup")}`}
            </text>
          </box>
        )}
      </For>
    </box>
  )
}

function Details(props: Review) {
  const dimensions = useTerminalDimensions()
  const text = useDialogText()
  const [height, setHeight] = createSignal(1)
  // Keep the outcome, timer and close button above the scrolling details.
  const bodyHeight = () => Math.min(height(), Math.max(2, dimensions().height - 9))
  return (
    <box paddingX={2} paddingY={1} gap={1}>
      <Header status={props.status} sessionID={props.sessionID} scrollable={height() > bodyHeight()} />
      <scrollbox focused height={bodyHeight()} scrollX={false}>
        <box flexShrink={0} gap={1} onSizeChange={function () { setHeight(this.height) }}>
          <Overview status={props.status} sessionID={props.sessionID} />
          <Show when={props.status.findings.length}><Findings status={props.status} /></Show>
          <Show when={["idle", "pending", "no-changes"].includes(props.status.state)}><ReviewPolicy /></Show>
          <Models status={props.status} />
          <Show when={props.status.files.length}><Files status={props.status} /></Show>
          <Show when={props.status.history}>
            {(entries: () => HistoryEntry[]) => <History entries={entries()} unavailable={props.status.historyUnavailable} />}
          </Show>
          <Show when={props.sessionID && !props.status.historyEnabled}>
            <text fg={text().muted}>History is off. Set "history" to true in the reviewer options to save counts.</text>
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
    if (session && !session.parentID && !session.revert) return session.location.directory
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
    watch?.open(() => (
      <Show when={status()}>{(value: () => Status) => <Details status={value()} sessionID={props.sessionID} />}</Show>
    ))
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
