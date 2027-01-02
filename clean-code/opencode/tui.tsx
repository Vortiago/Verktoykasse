// The prompt footer opens a read-only view of the current session's review.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { click } from "../sidecar-core/click.ts"
import { TabbedDialog } from "../sidecar-core/tabbed-dialog.tsx"
import { plain, type HistoryEntry, type Resolution, type Status } from "./rpc.ts"
import { MAX_FINDINGS, MAX_LOOKUPS, MAX_ROUNDS, MIN_ADDED_LINES } from "./limits.ts"
import { actualModel, attemptLabel, configuredModels, historyModel, modelWait } from "./model-lines.ts"
import { coverage, elapsed, explanation, headline, historyLine, historySummary, lastResult } from "./review-summary.ts"
import { countLabel, footerTone, label, warning, watchReview } from "./status-line.ts"

type Review = { status: Status, sessionID?: string }

function useDialogText() {
  const context = usePlugin()
  return () => context.theme.surface("dialog").text
}

function tone({ state, findings }: Status) {
  if (state === "resolved") return "success"
  if (warning(state) || findings.length) return "warning"
  return state === "clean" ? "success" : "info"
}

function Progress(props: Review) {
  const text = useDialogText()
  return (
    <box flexDirection="row" justifyContent="space-between" gap={1}>
      <text fg={text().feedback[tone(props.status)].base} flexShrink={1}><strong>● {headline(props.status)}</strong></text>
      <Show when={props.status.durationMs > 0}>
        <text fg={text().muted} flexShrink={0}>Elapsed: {elapsed(props.status.durationMs)}</text>
      </Show>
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

const resolutionLabel = { open: "Still open", resolved: "Resolved", unverified: "Unverified" }

function Findings(props: Review) {
  const text = useDialogText()
  return (
    <box gap={1}>
      <text fg={text().base}>
        <strong>{props.status.recheck ? "Recheck · original locations" : "Sent to the agent for verification"}</strong>
      </text>
      <For each={props.status.findings}>
        {item => (
          <box>
            <text fg={text().base}>
              <Show when={item.resolution}>
                {(resolution: () => Resolution) => (
                  <span style={{ fg: text().feedback[resolution() === "resolved" ? "success" : "warning"].base }}>
                    {resolutionLabel[resolution()]} ·{" "}
                  </span>
                )}
              </Show>
              <strong>{plain(item.path)}:{item.line}</strong> · {plain(item.rule)}
            </text>
            <Show when={item.resolution !== "resolved"}>
              <text fg={text().base}>{plain(item.reason)}</text>
              <text fg={text().muted}>Suggested fix: {plain(item.fix)}</text>
            </Show>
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
      <text fg={text().muted}>One silent recheck if the agent changes a flagged file. No second note.</text>
    </box>
  )
}

function Settings(props: Review) {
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
      <ReviewPolicy />
    </box>
  )
}

function Activity(props: Review) {
  const text = useDialogText()
  return (
    <box gap={1}>
      <Overview status={props.status} sessionID={props.sessionID} />
      <Show when={props.status.findings.length}><Findings status={props.status} /></Show>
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
      <Show when={!props.status.recheck && props.status.files.length}><Files status={props.status} /></Show>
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

function PastReviews(props: Review) {
  const text = useDialogText()
  return (
    <Switch fallback={<text fg={text().muted}>Loading history…</text>}>
      <Match when={!props.sessionID}><text fg={text().muted}>Open a session to see its history.</text></Match>
      <Match when={!props.status.historyEnabled}>
        <text fg={text().muted}>History is off. Set "history" to true in the reviewer options to save counts.</text>
      </Match>
      <Match when={props.status.history}>
        {(entries: () => HistoryEntry[]) => <History entries={entries()} unavailable={props.status.historyUnavailable} />}
      </Match>
    </Switch>
  )
}

function Details(props: Review) {
  const context = usePlugin()
  const text = useDialogText()
  const title = () => {
    const agent = props.sessionID && context.data.session.get(props.sessionID)?.agent
    return agent ? `Clean-code review · ${plain(agent)}` : "Clean-code review"
  }
  return (
    <TabbedDialog
      title={title()} text={text()} close={() => context.ui.dialog.clear()}
      tabs={[
        { label: "Activity", pinned: () => <Progress {...props} />, render: () => <Activity {...props} /> },
        { label: "History", render: () => <PastReviews {...props} /> },
        { label: "Settings", render: () => <Settings {...props} /> },
      ]}
    />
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

  function colour(current: Status) {
    const text = context.theme.text
    const tone = footerTone(current)
    return tone === "base" || tone === "muted" ? text[tone] : text.feedback[tone].base
  }
  return (
    <Show when={status()}>
      {(value: () => Status) => (
        <text
          fg={colour(value())} bg={hovered() ? context.theme.background.raised.high : undefined}
          selectable={false} wrapMode="none" flexShrink={value().state === "pending" ? 0 : 1}
          onMouseOver={() => setHovered(true)} onMouseOut={() => setHovered(false)} onMouse={click(open)}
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
