// canonical source: sidecar-core/tabbed-dialog.tsx@bad9432 sha256:5fb56c0714a0dc2086951a587f97f44415e401339da94cf9ce338be336acf295 - @generated vendored copy, do not edit here
// A terminal dialog with a fixed title and tabs. Only the selected tab mounts its content.
import { useKeyboard, useTerminalDimensions, type JSX } from "@opentui/solid"
import { For, Show, createSignal } from "solid-js"
import { click } from "./click.ts"
import { DialogHeader } from "./dialog-frame.tsx"

type Tab = {
  label: string
  pinned?: () => JSX.Element
  render: () => JSX.Element
}

type Props = {
  title: string
  text: Parameters<typeof DialogHeader>[0]["text"]
  close: () => void
  tabs: readonly [Tab, Tab, ...Tab[]]
}

// Leave room for OpenCode's dialog margins and the vertical padding inside the frame.
const FRAME_ROWS = 7

export function TabbedDialog(props: Props) {
  const dimensions = useTerminalDimensions()
  const [selected, select] = createSignal(0)
  const [headerRows, setHeaderRows] = createSignal(1)
  const [bodyRows, setBodyRows] = createSignal(1)
  const height = () => Math.min(bodyRows(), Math.max(2, dimensions().height - headerRows() - FRAME_ROWS))

  useKeyboard(key => {
    if (key.ctrl || key.meta || key.shift || (key.name !== "left" && key.name !== "right")) return
    key.stopPropagation()
    key.preventDefault()
    const count = props.tabs.length
    select(index => (index + (key.name === "left" ? -1 : 1) + count) % count)
  })

  return (
    <box paddingX={2} paddingY={1}>
      <box flexShrink={0} onSizeChange={function () { setHeaderRows(this.height) }}>
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={props.text.base} flexShrink={1} wrapMode="none" truncate><strong>{props.title}</strong></text>
          <box flexShrink={0}>
            <DialogHeader text={props.text} close={props.close} />
          </box>
        </box>
        <box flexDirection="row" gap={2} marginY={1}>
          <For each={props.tabs}>
            {(tab, index) => (
              <text
                fg={selected() === index() ? props.text.base : props.text.muted}
                selectable={false} onMouse={click(() => select(index()))}
              >
                {selected() === index() ? `[${tab.label}]` : tab.label}
              </text>
            )}
          </For>
          <text fg={props.text.muted} flexShrink={1} wrapMode="none">
            ←→ Switch{bodyRows() > height() ? "  ↑↓ Scroll" : ""}
          </text>
        </box>
        {props.tabs[selected()].pinned?.()}
      </box>
      <Show when={props.tabs[selected()]} keyed>
        {(tab: Tab) => (
          <scrollbox focused height={height()} scrollX={false}>
            <box flexShrink={0} onSizeChange={function () { setBodyRows(this.height) }}>
              {tab.render()}
            </box>
          </scrollbox>
        )}
      </Show>
    </box>
  )
}
