// The Claude Code half of the summary sidecar: what the job reads, and the card it fills.
import { atom, read, update } from "claude-code"
import type { Register } from "claude-code"
import { CHECK_INTERVAL_MS, summaryJob } from "../../jobs/summary/index.ts"
import { summaryTimestamp } from "../../jobs/summary/timestamp.ts"
import { attachSession, createFollower, followSession } from "../../sidecar-core/claude-code/follow-session.ts"
import { drawSidecarPane, openSidecarPane } from "../../sidecar-core/claude-code/pane.tsx"
import { timeoutAfter } from "../../sidecar-core/sidecar.js"
import { readEvidence } from "./tools.ts"

const MINUTE_MS = 60_000

const saved = atom({ plugin: "summary-sidecar", key: "view" } as const, null, { shape: "view-1" })

export const register: Register = (on, options) => {
  const model = String(options.model)
  const follower = createFollower({
    self: "summary-sidecar",
    job: summaryJob,
    model,
    effort: "low",
    timeout: timeoutAfter(5, "Summary update"),
    retryDelaysMs: [],
    intervalMs: CHECK_INTERVAL_MS,
    readTool: readEvidence,
  })
  followSession(on, follower)
  drawSidecarPane(on, { command: "summary", title: "Summary" })

  on("session.start", async ($, e, next) => {
    attachSession($, follower, e, {
      load: () => read($, saved),
      update: change => update($, saved, change, { lasts: "transcript" }),
    })
    // Refused if the person has a command of that name. The pane still opens with the session.
    await $.command.register({ name: "summary", description: "Show the session summary" }).catch(() => {})
    if (e.isInteractive) {
      void openSidecarPane($)
      // The age of the summary is part of the card.
      $.clock.every(MINUTE_MS, () => $.ui.invalidate("ui.render"))
    }
    return next(e)
  })

  on("ui.render", { plugin: "summary-sidecar", component: "card" }, async ($, e) => {
    follower.drawn()
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    const view = await read($, saved)
    const summary = view?.data
    const table = summary?.results && [["", ...summary.results.columns], ...summary.results.rows]
    return (
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>{summary?.headline ?? "Summary"}</Text>
        {summary ? <Text dimColor>{summaryTimestamp(view, Date.now())}</Text> : <Text dimColor>No summary</Text>}
        {summary && <Box marginTop={1}>{summary.markdown ? <Markdown text={summary.pitch} /> : <Text>{summary.pitch}</Text>}</Box>}
        {table && (
          <Box flexDirection="column" marginTop={1}>
            {summary.results?.scope && <Text dimColor>{summary.results.scope}</Text>}
            {table.map((cells, row) => (
              <Box gap={1}>
                {cells.map((cell, column) => (
                  <Box flexGrow={column ? 3 : 4} width={column ? "30%" : "40%"}>
                    <Text dimColor={!row || !column}>{cell || " "}</Text>
                  </Box>
                ))}
              </Box>
            ))}
          </Box>
        )}
        {view?.problem && <Text color="warning">{view.problem}</Text>}
        <Box gap={2} marginTop={1}>
          <Button key="refresh" label="Refresh" onPress={() => follower.refresh()} />
          <Text dimColor>{model}{view?.busy ? " · updating" : ""}</Text>
        </Box>
      </Box>
    )
  })
}
