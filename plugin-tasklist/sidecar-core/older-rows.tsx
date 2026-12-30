// canonical source: sidecar-core/older-rows.tsx@4000ae9 sha256:8e699a99f394446927edb3007e199ec13bd12de6518764df3e8fec98163becb4 - @generated vendored copy, do not edit here
// The line that shows or hides the older entries of a sidebar list. A .tsx file for the reason in dialog-frame.tsx.
import type { JSX } from "@opentui/solid"
import { usePlugin } from "@opencode/plugin/tui"
import { Show, createSignal } from "solid-js"
import { click } from "./click.ts"

interface Props {
  /** The entry in the command palette that does the same as a click. */
  command: { id: string, title: string, group: string }
  label(isExpanded: boolean): string
  children: JSX.Element
}

export function OlderRows(props: Props) {
  const context = usePlugin()
  const [expanded, setExpanded] = createSignal(false)
  const [hovered, setHovered] = createSignal(false)
  const toggle = () => { setExpanded(value => !value) }
  context.keymap.layer(() => ({
    mode: "global",
    commands: [{ ...props.command, palette: true, run: toggle }],
  }))

  return (
    <box flexDirection="column" flexShrink={0}>
      <text
        selectable={false}
        fg={hovered() ? context.theme.text.base : context.theme.text.muted}
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
        onMouse={click(toggle)}
      >
        {props.label(expanded())}
      </text>
      <Show when={expanded()}>{props.children}</Show>
    </box>
  )
}
