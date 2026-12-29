// canonical source: sidecar-core/claude-code/pane.tsx@8944c26 sha256:f1bbc3e31a2475661277798cc724d4237484b3af02ad63c90a4ff78363a1d0bb - @generated vendored copy, do not edit here
// One pane for all sidecars. Each plugin draws its own card, and the plugin that opened the pane
// places the cards of all of them. A plugin that is not installed leaves its place empty.
import type { EngineInterface, On } from "claude-code"

const PANE = "sidecars"

/** Call it once in `register`. The plugin answers `ui.render` for its own component `card`. */
export function drawSidecarPane(on: On) {
  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) => {
    const { Box } = $.ui.resolve(e)
    return (
      <Box flexDirection="column" paddingLeft={1}>
        {await $.ui.render({ plugin: "summary-sidecar", component: "card", props: {} })}
        {await $.ui.render({ plugin: "tasklist-sidecar", component: "card", props: {} })}
      </Box>
    )
  })
}

/** Another sidecar can already hold the pane, and then it shows this card too. */
export async function openSidecarPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: "Sidecars" }).catch(() => {})
}
