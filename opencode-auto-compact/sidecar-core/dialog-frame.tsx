// canonical source: sidecar-core/dialog-frame.tsx@21c1fbe sha256:2840320a0f2eb033b7c7242fe731c286edc4865b5f1935ed057e067f71af709d - @generated vendored copy, do not edit here
// The parts every sidecar dialog draws around its own content. A .tsx file, because OpenCode gives
// only those the solid-js of the terminal when the plugin is an installed package.
import { useTerminalDimensions, type JSX } from "@opentui/solid"
import { createSignal } from "solid-js"
import { click } from "./click.ts"

type Colour = JSX.IntrinsicElements["text"]["fg"]

export function DialogHeader(props: { text: { base: Colour, muted: Colour }, close: () => void, children?: JSX.Element }) {
  return (
    <box flexDirection="row" justifyContent="space-between">
      <text fg={props.text.base}>{props.children}</text>
      <text selectable={false} fg={props.text.muted} onMouse={click(() => props.close())}>Close · esc</text>
    </box>
  )
}

/**
 * The height of a scrollbox that is as tall as its content, until the terminal is too short.
 * `reservedRows` counts the rows of the dialog around the scrollbox and the host's margins.
 */
export function fitContent(reservedRows: number) {
  const dimensions = useTerminalDimensions()
  const [contentHeight, setContentHeight] = createSignal(1)
  return {
    height: () => Math.min(contentHeight(), Math.max(2, dimensions().height - reservedRows)),
    /** Give it to `onSizeChange` of the box inside the scrollbox. */
    measure(this: { height: number }) { setContentHeight(this.height) },
  }
}
