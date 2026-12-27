// The status line half: shows that auto mode is loaded, and its mode. It asks the server, so it shows
// nothing when the server half is not running, and works against a remote server.
import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { AutoMode, type Status } from "./rpc.ts"

interface Context {
  readonly client: { rpc(contract: typeof AutoMode): { status(input: Record<string, never>): Promise<unknown> } }
  readonly data: { on(event: "server.connected", callback: () => void): () => void }
  readonly theme: { readonly text: { readonly muted: unknown; readonly base: unknown } }
  readonly ui: { slot(claim: { append: "prompt.footer.status"; render: () => unknown }): () => void }
}

const LABEL: Record<Status["mode"], string> = {
  log: "auto mode: log",
  enforce: "auto mode: on",
  misconfigured: "auto mode: bad options",
}

function StatusLine({ context }: { readonly context: Context }) {
  const rpc = context.client.rpc(AutoMode)
  const [status, setStatus] = createSignal<Status>()

  const refresh = async () => {
    try {
      setStatus((await rpc.status({})) as Status)
    } catch {
      // A stale label would claim a protection that may be gone.
      setStatus(undefined)
    }
  }

  onMount(() => {
    void refresh()
    onCleanup(context.data.on("server.connected", () => void refresh()))
  })

  return (
    <Show when={status()}>
      {(current) => (
        <text fg={current().mode === "log" ? context.theme.text.muted : context.theme.text.base} wrapMode="none">
          {LABEL[current().mode]}
        </text>
      )}
    </Show>
  )
}

export default {
  id: "auto-mode.tui",
  setup: (context: Context) =>
    context.ui.slot({ append: "prompt.footer.status", render: () => <StatusLine context={context} /> }),
}
