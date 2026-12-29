// The server sends changes. Only the visible countdown ticks locally.
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { rows, type Native, type Status } from "./core/sidebar.js"
import { Compaction, sessionStatus } from "./rpc.ts"

function Meter(props: { progress: number }) {
  const context = usePlugin()
  const feedback = context.theme.text.feedback
  const colour = () => props.progress >= 0.9 ? feedback.error : props.progress >= 0.7 ? feedback.warning : feedback.success
  const filled = () => Math.floor(props.progress * 10)
  return (
    <text fg={context.theme.text.faint}>
      <span style={{ fg: colour().base }}>{"█".repeat(filled())}</span>{"░".repeat(10 - filled())}
    </text>
  )
}

function Panel(props: { sessionID: string }) {
  const context = usePlugin()
  const rpc = context.client.rpc(Compaction)
  const [state, setState] = createSignal<Status>()
  const [native, setNative] = createSignal<Native>({})
  const [now, setNow] = createSignal(Date.now())
  const directory = createMemo(() => context.data.session.get(props.sessionID)?.location.directory)

  createEffect(() => {
    const sessionID = props.sessionID
    const location = directory()
    setState(undefined)
    if (!location) return
    let revision = 0
    const refresh = async () => {
      const request = ++revision
      try {
        const result = await sessionStatus(rpc, sessionID, location)
        if (request !== revision) return
        setState(result.limit ? result : undefined)
      } catch {
        // A disconnected server cannot confirm that the timer is still active.
        if (request !== revision) return
        setState(undefined)
      }
    }
    let stop: (() => void) | undefined
    function connect() {
      stop?.()
      stop = rpc.events.on("updated", ({ data }) => {
        if (data.sessionID === sessionID) void refresh()
      })
      void refresh()
    }
    connect()
    const off = context.data.on("server.connected", connect)
    const updated = context.data.on("config.updated", connect)
    const models = context.data.on("model.updated", refresh)
    onCleanup(() => {
      revision++
      stop?.()
      off()
      updated()
      models()
    })
  })

  const visible = createMemo(() => Boolean(state()))
  createEffect(() => {
    const location = { directory: directory() }
    if (!visible()) return
    let revision = 0
    async function readNative() {
      const request = ++revision
      const options: Native = {}
      try {
        const entries = await context.client.config.get({ location })
        for (const entry of entries) {
          if (entry.type === "document") Object.assign(options, entry.info.compaction)
        }
      } catch {
        // Older servers may only support the default estimate.
      }
      if (request === revision) setNative(options)
    }
    void readNative()
    const off = context.data.on("config.updated", readNative)
    onCleanup(() => {
      revision++
      off()
    })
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
      if (model && (message.model.id !== model.id || message.model.providerID !== model.providerID)) break
      const { input, output, cache } = message.tokens
      if (input + cache.read + cache.write > 0) return { ...status, size: input + output + cache.read + cache.write }
    }
    return status
  }

  return (
    <Show when={state()}>
      {(status: () => Status) => (
        <box flexDirection="column">
          <text fg={context.theme.text.muted}>Compaction</text>
          <For each={rows(measured(status()), native(), context.data.session.status(props.sessionID) === "running", now())}>
            {(row) => (
              <box flexDirection="row" justifyContent="space-between">
                <text fg={context.theme.text.base}>{row.label.padEnd(10)}</text>
                <Show when={row.progress !== undefined}>
                  <Meter progress={row.progress ?? 0} />
                </Show>
                <text fg={row.progress === undefined ? context.theme.text.muted : context.theme.text.base}>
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
