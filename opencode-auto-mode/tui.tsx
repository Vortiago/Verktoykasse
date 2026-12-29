// The footer opens a read-only view of the current session's reviews.
import { useTerminalDimensions, type JSX } from "@opentui/solid"
import { Index, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { MAX_FILES_PER_REQUEST, MAX_REQUESTS } from "./evidence.ts"
import type { ReviewStatus, Status } from "./rpc.ts"
import { click, decisionLabel, watchStatus, type StatusContext } from "./status-line.ts"

type Colour = JSX.IntrinsicElements["text"]["fg"]
interface Colours {
  base: Colour
  muted: Colour
  feedback: Record<"success" | "error" | "warning" | "info", { base: Colour }>
}

type Context = StatusContext & {
  readonly location?: { directory: string }
  readonly data: {
    location: { default(): { directory: string } }
    session: { get(id: string): { location: { directory: string } } | undefined }
  }
  readonly theme: { text: Colours; surface(name: "dialog"): { text: Colours } }
  readonly keymap: {
    layer(create: () => {
      mode: string
      commands: { id: string; title: string; palette: true; enabled(): boolean; run(): void }[]
    }): void
  }
  readonly ui: { slot(claim: { append: "prompt.footer.status"; render: (footer: { sessionID?: string }) => JSX.Element }): () => void }
}

const LABEL: Record<Status["mode"], string> = {
  log: "log",
  enforce: "on",
  misconfigured: "bad options",
}

function plain(value: string) {
  return value.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, "�")
}

function duration(ms: number) {
  return ms < 1_000 ? `${ms} ms` : `${(ms / 1_000).toFixed(1)} s`
}

function ReviewRow(props: { review: () => ReviewStatus; mode: Status["mode"]; text: Colours }) {
  const { review } = props
  const colour = () => {
    const { feedback } = props.text
    if (review().effect === "deny") return feedback.error.base
    if (review().effect === "ask") return feedback.warning.base
    if (review().effect === "allow") return feedback.success.base
    return feedback.info.base
  }
  return (
    <box flexShrink={0}>
      <text fg={props.text.base}>
        <span style={{ fg: props.text.muted }}>{new Date(review().time).toTimeString().slice(0, 8)}{"  "}</span>
        <span style={{ fg: colour() }}><strong>{decisionLabel(props.mode, review().effect).padEnd(props.mode === "log" ? 13 : 10)}</strong></span>
        {plain(review().action)} · {plain(review().passes)} · {duration(review().ms)}
      </text>
      <Show when={review().detail}>
        {(detail) => <text fg={props.text.muted}>{"  "}{plain(detail())}</text>}
      </Show>
    </box>
  )
}

function Details(props: { context: Context; status: Status; sessionID?: string }) {
  const { context } = props
  const dimensions = useTerminalDimensions()
  const text = () => context.theme.surface("dialog").text
  const [height, setHeight] = createSignal(1)
  // Leave room for the header, padding and dialog margins in a short terminal.
  const bodyHeight = () => Math.min(height(), Math.max(2, dimensions().height - 8))
  const empty = () => {
    if (!props.sessionID) return "Open a session to see its reviews."
    if (!props.status.reviews) return "Loading reviews…"
    return "No reviews since auto mode loaded. Routine reads and edits can skip review."
  }
  return (
    <box paddingX={2} paddingY={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={text().base}><strong>Auto mode</strong> · {LABEL[props.status.mode]}</text>
        <text selectable={false} fg={text().muted} onMouseUp={click(() => context.ui.dialog.clear())}>Close · esc</text>
      </box>
      <scrollbox focused height={bodyHeight()} scrollX={false}>
        <box flexShrink={0} gap={1} onSizeChange={function () { setHeight(this.height) }}>
          <Show when={props.status.model} fallback={
            <text fg={text().feedback.warning.base}>Check the auto mode options in opencode.jsonc. The reviewer cannot run.</text>
          }>
            {(model) => (
              <box gap={1}>
                <box gap={1}>
                  <text fg={text().base}><strong>This session</strong> · Quick pass {props.status.quickPass ? "on" : "off"}</text>
                  <Index each={props.status.reviews} fallback={<text fg={text().muted}>{empty()}</text>}>
                    {(review) => <ReviewRow review={review} mode={props.status.mode} text={text()} />}
                  </Index>
                </box>
                <box>
                  <text fg={text().base}><strong>{"Full review "}</strong>{plain(model())}</text>
                  <Show when={props.status.quickPass ? props.status.quickVariant : undefined}>
                    {(variant) => <text fg={text().base}><strong>{"Quick pass  "}</strong>Same model, #{plain(variant())}</text>}
                  </Show>
                  <text fg={text().base}><strong>{"Fallback    "}</strong>{props.status.fallbackModel && props.status.fallbackModel !== model() ? `${plain(props.status.fallbackModel)} · on refusal` : "Off"}</text>
                  <text fg={text().muted}>{props.status.quickPass ? "The quick pass uses no tools. Unclear calls get a full review." : "Every reviewed call gets a full review."}</text>
                  <text fg={text().muted}>Full review: up to {MAX_REQUESTS} read-only requests. Each can read up to {MAX_FILES_PER_REQUEST} files.</text>
                  <text fg={text().muted}>
                    {props.status.mode === "log" ? "Log only. OpenCode keeps its own decisions." :
                      props.status.attended ? "Without a verdict, auto mode asks you." : "Unattended. Without a verdict, auto mode denies the call."}
                  </text>
                </box>
              </box>
            )}
          </Show>
        </box>
      </scrollbox>
    </box>
  )
}

function StatusLine(props: { context: Context; sessionID?: string }) {
  const { context } = props
  const [status, setStatus] = createSignal<Status>()
  const [hovered, setHovered] = createSignal(false)
  const directory = createMemo(() => props.sessionID
    ? context.data.session.get(props.sessionID)?.location.directory
    : (context.location ?? context.data.location.default()).directory)
  let watch: ReturnType<typeof watchStatus> | undefined

  createEffect(() => {
    const path = directory()
    setStatus(undefined)
    if (!path) return
    watch = watchStatus(context, props.sessionID, path, setStatus)
    onCleanup(watch.dispose)
  })

  function open() {
    watch?.open(() => <Show when={status()}>{(value) => <Details context={context} status={value()} sessionID={props.sessionID} />}</Show>)
  }

  context.keymap.layer(() => ({
    mode: "global",
    commands: [{ id: "auto-mode.status", title: "Show auto mode activity", palette: true, enabled: () => !!status(), run: open }],
  }))

  return (
    <Show when={status()}>
      {(current) => (
        <text
          fg={hovered() ? context.theme.text.feedback.info.base : current().mode === "log" ? context.theme.text.muted : context.theme.text.base}
          selectable={false} wrapMode="none"
          onMouseOver={() => setHovered(true)} onMouseOut={() => setHovered(false)} onMouseUp={click(open)}
        >
          auto mode: {LABEL[current().mode]}
        </text>
      )}
    </Show>
  )
}

export default {
  id: "auto-mode.tui",
  setup: (context: Context) =>
    context.ui.slot({ append: "prompt.footer.status", render: (footer) => <StatusLine context={context} sessionID={footer.sessionID} /> }),
}
