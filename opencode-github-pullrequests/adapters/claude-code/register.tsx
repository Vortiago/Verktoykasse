// The Claude Code half: the hooks that find pull requests, and the card that shows them.
import { atom, read, update } from "claude-code"
import type { Register } from "claude-code"
import { pullRequestRef } from "../../jobs/pullrequests.ts"
import { drawSidecarPane, openSidecarPane } from "../../sidecar-core/claude-code/pane.tsx"
import { attachPullRequests, createPullRequestFollower } from "./follow-pullrequests.ts"

const saved = atom({ plugin: "pullrequests-sidecar", key: "view" } as const, null, { shape: "view-1" })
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
    const { Box, Link, Text } = $.ui.resolve(e)
    const view = await read($, saved)
    const requests = Object.entries(view?.requests ?? {})
    if (!requests.length) return <Box />
    return (
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>Pull requests</Text>
        {requests.map(([url, { pullRequest }]) => {
          const ref = pullRequestRef(url)
          const state = pullRequest?.state
          return (
            <Box flexDirection="column">
              <Text dimColor><Text color={state && STATE_COLOURS[state]}>▪</Text> PR {ref?.number} · {state ?? "checking"}</Text>
              <Link href={url} label={pullRequest?.title || ref?.repository} />
            </Box>
          )
        })}
        {view?.problem && <Text color="warning">{view.problem}</Text>}
      </Box>
    )
  })
}
