// One pane for all sidecars. Each plugin draws its own card, and the plugin that opened the pane
// places the cards of all of them. A plugin that is not installed leaves its place empty.
import type { EngineInterface, On } from "claude-code"

const PANE = "sidecars"

/**
 * Call it once in `register`. The plugin answers `ui.render` for its own component `card`, and
 * registers the command that opens the pane.
 */
export function drawSidecarPane(on: On, { command, title }: { command: string, title: string }) {
  on("command.run", { command }, async $ => {
    await openSidecarPane($)
    return { text: title }
  })
  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) => {
    const { Box } = $.ui.resolve(e)
    const cards = await Promise.all([
      $.ui.render({ plugin: "summary-sidecar", component: "card", props: {} }),
      $.ui.render({ plugin: "tasklist-sidecar", component: "card", props: {} }),
    ])
    return <Box flexDirection="column" paddingLeft={1}>{cards}</Box>
  })
}

/** Another sidecar can already hold the pane, and then it shows this card too. */
export async function openSidecarPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: "Sidecars" }).catch(() => {})
}
