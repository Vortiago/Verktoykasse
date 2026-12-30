// canonical source: sidecar-core/claude-code/pane.tsx@80eccc3 sha256:6682dd424108dda46226333afd3d2f6677014f05c1899270185a88fc0cc5fd4c - @generated vendored copy, do not edit here
// One pane for all sidecars. Each plugin draws its own card, and the plugin that opened the pane
// places the cards of all of them. A plugin that is not installed leaves its place empty.
import type { EngineInterface, On } from "claude-code"

const PANE = "sidecars"

/**
 * Call it once in `register`. The plugin answers `ui.render` for its own component `card`, and
 * registers the command that opens the pane.
 */
export function drawSidecarPane(on: On, { command, title }: { command: string, title: string }) {
  // In a narrow terminal only a person's command can place the pane, and only its holder can open it.
  // So each sidecar tries for the commands of all of them.
  on("command.run", { command: ["summary", "pullrequests", "tasklist"] }, async ($, e, next) => {
    if (!await isSidecarCommand($, e.command)) return next(e)
    await openSidecarPane($)
    const answer = await next(e)
    return e.command === command ? { text: title } : answer
  })
  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) => {
    const { Box } = $.ui.resolve(e)
    const cards = await Promise.all([
      $.ui.render({ plugin: "summary-sidecar", component: "card", props: {} }),
      $.ui.render({ plugin: "pullrequests-sidecar", component: "card", props: {} }),
      $.ui.render({ plugin: "tasklist-sidecar", component: "card", props: {} }),
    ])
    return <Box flexDirection="column" paddingLeft={1}>{cards}</Box>
  })
}

/** The person can have a command of the same name, and that one stays theirs. */
async function isSidecarCommand($: EngineInterface, name: string) {
  return (await $.command.list()).some(known => known.name === name && known.plugin === `${name}-sidecar`)
}

/** Another sidecar can already hold the pane, and then it shows this card too. */
export async function openSidecarPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: "Sidecars" }).catch(() => {})
}
