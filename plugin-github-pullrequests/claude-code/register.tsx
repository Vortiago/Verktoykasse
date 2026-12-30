// The Claude Code half: the hooks that find pull requests, and the card that shows them.
import { atom, read, update } from "claude-code"
import type { Register } from "claude-code"
import { groupPullRequests, olderLabel } from "../scripts/display.ts"
import { pullRequestRef } from "../scripts/links.ts"
import { drawSidecarPane, openSidecarPane } from "../sidecar-core/claude-code/pane.tsx"
import { attachPullRequests, createPullRequestFollower } from "./follow-pullrequests.ts"

const saved = atom({ plugin: "pullrequests-sidecar", key: "view" } as const, null, { shape: "view-1" })
const isOlderShown = atom({ plugin: "pullrequests-sidecar", key: "isOlderShown" } as const, false)
const STATE_COLOURS = { open: "success", draft: "warning", merged: "claude", abandoned: "error" } as const

export const register: Register = on => {
  const follower = createPullRequestFollower()
  drawSidecarPane(on, { command: "pullrequests", title: "Pull requests" })

  on("session.start", async ($, e, next) => {
    attachPullRequests($, follower, e, {
      load: () => read($, saved),
      update: change => update($, saved, change, { lasts: "transcript" }),
    })
    // Refused if the person has a command of that name. The pane still opens with the session.
    await $.command.register({ name: "pullrequests", description: "Show the session's pull requests" }).catch(() => {})
    if (e.isInteractive) void openSidecarPane($)
    return next(e)
  })
  on("tool.call", async (_, e, next) => {
    const startedAt = Date.now()
    const answer = await next(e)
    follower.toolReturned(answer, startedAt)
    return answer
  })
  // A rewind puts back an older view without ending the session.
  on("session.load", async (_, e, next) => {
    const loaded = await next(e)
    if (loaded.id) follower.rewound()
    return loaded
  })
  on("session.end", (_, e, next) => {
    follower.rewound()
    return next(e)
  })

  on("ui.render", { plugin: "pullrequests-sidecar", component: "card" }, async ($, e) => {
    const { Box, Button, Link, Text } = $.ui.resolve(e)
    const view = await read($, saved)
    const { visible, older } = groupPullRequests(
      Object.entries(view?.requests ?? {}).map(([url, { pullRequest }]) => ({ ...pullRequest, url })),
    )
    if (!visible.length) return <Box />
    const isExpanded = await read($, isOlderShown)
    const row = ({ url, title, state }: typeof visible[number]) => {
      const ref = pullRequestRef(url)
      return (
        <Box flexDirection="column">
          <Text dimColor><Text color={state && STATE_COLOURS[state]}>▪</Text> PR {ref?.number} · {state ?? "checking"}</Text>
          <Link href={url} label={title || ref?.repository} />
        </Box>
      )
    }
    return (
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Pull requests</Text>
        {visible.map(row)}
        {older.length > 0 && (
          <Button
            key="older" plain dimColor
            label={olderLabel(older.length, isExpanded)}
            onPress={() => update($, isOlderShown, shown => !shown)}
          />
        )}
        {isExpanded && older.map(row)}
        {view?.problem && <Text color="warning">{view.problem}</Text>}
      </Box>
    )
  })
}
