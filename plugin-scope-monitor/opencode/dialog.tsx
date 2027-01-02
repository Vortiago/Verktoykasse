// The dialog reads saved scope on demand. Its buttons act only on the displayed version and request.
import { usePlugin } from "@opencode/plugin/tui"
import { For, Show, createSignal, onCleanup } from "solid-js"
import { click } from "../sidecar-core/click.ts"
import { DialogHeader, fitContent } from "../sidecar-core/dialog-frame.tsx"
import { runRequest } from "../sidecar-core/request.ts"
import { modelLabel } from "../sidecar-core/settings.js"
import { shorten } from "../sidecar-core/transcript.js"
import { watchSession } from "../sidecar-core/watch.ts"
import { ScopeMonitor, type Status } from "./rpc.ts"
import type { Source } from "../jobs/scope/requirements.ts"
import type { Decision, Scope, ScopeView } from "./scope.ts"

const labels = { initial: "Initial request", instruction: "User instruction", approved: "Approved", rejected: "Rejected" }
const assessments = {
  ok: "No clear detour found.",
  expansion: "Possible extra responsibility.",
  repair: "The current approach may be creating extra work.",
  retry: "An earlier attempt appears to be repeating.",
  proposal: "The reviewer identified a possible change of scope.",
}
const PREVIEW_CHARS = 360

function Action(props: { label: string; run(): void; disabled?: boolean }) {
  const ctx = usePlugin()
  const theme = () => ctx.theme.surface("dialog")
  const [hovered, hover] = createSignal(false)
  const state = () => ({ hovered: hovered(), disabled: !!props.disabled })
  return (
    <box paddingX={1} flexShrink={0} backgroundColor={theme().background.action.secondary.state(state())}
      onMouseOver={() => hover(true)} onMouseOut={() => hover(false)}
      onMouse={click(() => { if (!props.disabled) props.run() })}>
      <text selectable={false} fg={theme().text.action.secondary.state(state())}>{props.label}</text>
    </box>
  )
}

function History(props: { scope: Scope }) {
  const ctx = usePlugin()
  const text = () => ctx.theme.surface("dialog").text
  return (
    <box flexShrink={0}>
      <text fg={text().base}><strong>Scope history</strong></text>
      <For each={props.scope.history}>
        {entry => (
          <box flexShrink={0}>
            <text fg={text().muted}>{new Date(entry.at).toLocaleString()} · {labels[entry.kind]}</text>
            <Show when={entry.kind !== "initial" || entry.text.length > PREVIEW_CHARS}>
              <text fg={text().base}>{entry.text}</text>
            </Show>
            <Show when={entry.reason}><text fg={text().muted}>Proposed because: {entry.reason}</text></Show>
          </box>
        )}
      </For>
    </box>
  )
}

function SourceDetails(props: { source: Source }) {
  const ctx = usePlugin()
  const text = () => ctx.theme.surface("dialog").text
  return (
    <box flexShrink={0}>
      <Show when={props.source.key !== "request" && props.source.title}>
        <text fg={text().base}><strong>{props.source.ref} · {props.source.title}</strong></text>
        <text fg={text().muted}>Comments read: {props.source.comments}</text>
      </Show>
      <Show when={props.source.incomplete}>
        <text fg={text().feedback.warning.base}>Could not read or interpret all of {props.source.ref} and its links.</text>
      </Show>
      <Show when={props.source.criteria.length}>
        <text fg={text().base}><strong>Acceptance criteria</strong></text>
        <For each={props.source.criteria}>{line => <text fg={text().base}>• {line}</text>}</For>
      </Show>
      <Show when={props.source.exclusions.length}>
        <text fg={text().base}><strong>Explicit exclusions</strong></text>
        <For each={props.source.exclusions}>{line => <text fg={text().base}>• {line}</text>}</For>
      </Show>
      <Show when={props.source.related.length}>
        <text fg={text().base}><strong>Related issues · context only</strong></text>
        <For each={props.source.related}>
          {item => <text fg={text().muted}>{item.relation}: {item.ref} · {item.title}</text>}
        </For>
      </Show>
    </box>
  )
}

export function ScopeDialog(props: { sessionID: string; directory: string; status: Status }) {
  const ctx = usePlugin()
  const text = () => ctx.theme.surface("dialog").text
  const { sessionID, directory } = props
  const location = { directory }
  const rpc = ctx.client.rpc(ScopeMonitor)
  const lifetime = new AbortController()
  const [scope, show] = createSignal<ScopeView>()
  const [saving, save] = createSignal(false)
  const [problem, report] = createSignal("")
  const watch = watchSession({
    data: ctx.data, updates: rpc.events, sessionID, directory,
    read: async signal => await rpc.scope({ sessionID }, { location, signal }) as ScopeView,
    show(value) { show(value); report("") },
    lost() { show(undefined); report("Could not read the saved scope.") },
  })
  onCleanup(() => {
    lifetime.abort()
    watch.dispose()
  })

  async function decide(input: Decision) {
    if (saving() || lifetime.signal.aborted) return
    save(true)
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])
    try {
      const result = await runRequest(signal, () => rpc.decide({ sessionID, ...input }, { location, signal })) as { applied: boolean }
      if (lifetime.signal.aborted) return
      await watch.refresh()
      if (!result.applied) report("The scope changed. Check the latest request before deciding.")
    } catch {
      if (!lifetime.signal.aborted) {
        await watch.refresh()
        report("Could not confirm the decision. Check the scope history.")
      }
    } finally {
      save(false)
    }
  }

  // Keep the header, status and dialog margins outside the scrolling area.
  const body = fitContent(10)
  return (
    <box paddingX={2} paddingY={1} gap={1}>
      <DialogHeader text={text()} close={() => ctx.ui.dialog.clear()}><strong>Scope Monitor</strong></DialogHeader>
      <scrollbox height={body.height()} scrollX={false}>
        <box gap={1} flexShrink={0} onSizeChange={body.measure}>
          <Show when={problem()}><text fg={text().feedback.warning.base}>{problem()}</text></Show>
          <Show when={props.status.state === "error"}>
            <text fg={text().feedback.warning.base}>The last check failed. The saved scope still applies.</text>
          </Show>
          <Show when={scope()} fallback={<text fg={text().muted}>{problem() ? "" : "Reading scope…"}</text>}>
            {(current: () => ScopeView) => (
              <Show when={current().version} fallback={
                <text fg={text().muted}>{props.status.state === "off"
                  ? "No reviewer configured." : "The first request in a coding session sets the scope."}</text>
              }>
                <box flexShrink={0}>
                  <text fg={text().base}><strong>Current scope · v{current().version}</strong></text>
                  <For each={current().history.filter(entry => entry.kind !== "rejected")}>
                    {entry => <text fg={text().base}>{entry.kind === "initial" ? "" : `${labels[entry.kind]}: `}{shorten(entry.text, PREVIEW_CHARS)}</text>}
                  </For>
                </box>
                <For each={current().pending}>
                  {(item, index) => {
                    const id = item.id
                    const version = current().version
                    return (
                      <box gap={1} flexShrink={0}>
                        <box flexShrink={0}>
                          <text fg={text().feedback.warning.base}><strong>Pending change · {index() + 1} of {current().pending.length}</strong></text>
                          <text fg={text().base}>+ {item.change}</text>
                          <text fg={text().muted}>Reason: {item.reason}</text>
                          <text fg={text().muted}>Your request: “{item.request}”</text>
                          <text fg={text().muted}>Observed work: “{item.work}”</text>
                          <Show when={item.related}><text fg={text().muted}>Tracked separately: {item.related}</text></Show>
                        </box>
                        <box flexShrink={0}>
                          <text fg={text().base}>Add this to the scope? Tool permissions stay unchanged.</text>
                          <box flexDirection="row" gap={1} flexWrap="wrap">
                            <Action label="Approve" disabled={saving()} run={() => void decide({ id, version, decision: "approve" })} />
                            <Action label="Reject" disabled={saving()} run={() => void decide({ id, version, decision: "reject" })} />
                            <Action label="Decide later" run={() => ctx.ui.dialog.clear()} />
                          </box>
                        </box>
                      </box>
                    )
                  }}
                </For>
                <For each={current().sources.filter(source => source.title || source.incomplete)}>
                  {source => <SourceDetails source={source} />}
                </For>
                <Show when={current().latest}>
                  {(latest: () => NonNullable<ScopeView["latest"]>) => (
                    <box flexShrink={0}>
                      <text fg={text().base}><strong>Latest check · v{latest().version} · {new Date(latest().at).toLocaleTimeString()}</strong></text>
                      <text fg={text().muted}>{assessments[latest().verdict]} {latest().work && `“${latest().work}”`}</text>
                    </box>
                  )}
                </Show>
                <History scope={current()} />
              </Show>
            )}
          </Show>
        </box>
      </scrollbox>
      <box flexDirection="row" gap={1} justifyContent="space-between">
        <text fg={text().muted} wrapMode="none" truncate>
          {props.status.checks} {props.status.checks === 1 ? "check" : "checks"} · {props.status.nudges} {props.status.nudges === 1 ? "nudge" : "nudges"}
          {saving() ? " · Saving…" : props.status.state === "checking" ? " · Checking…" : ""}
        </text>
        <text fg={text().muted} wrapMode="none" truncate>
          {props.status.model ? modelLabel({ model: props.status.model, effort: props.status.effort }) : "Off"}
        </text>
      </box>
    </box>
  )
}
