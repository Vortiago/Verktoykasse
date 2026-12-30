// The Claude Code half of the tasklist sidecar: what the job reads, and the card it fills.
import { atom, read, update } from "claude-code"
import type { Register } from "claude-code"
import { groupTasks, MARKS, olderLabel } from "../../jobs/tasklist/display.js"
import { tasklistJob } from "../../jobs/tasklist/index.js"
import { formatCompactionContext } from "../../jobs/tasklist/prompt.js"
import { isOpen } from "../../jobs/tasklist/tasks.js"
import { attachSession, createFollower, followSession } from "../../sidecar-core/claude-code/follow-session.ts"
import { drawSidecarPane, openSidecarPane } from "../../sidecar-core/claude-code/pane.tsx"
import { timeoutAfter } from "../../sidecar-core/sidecar.js"
import { describeTool } from "./tools.ts"

const saved = atom({ plugin: "tasklist-sidecar", key: "view" } as const, null, { shape: "view-1" })
const isOlderShown = atom({ plugin: "tasklist-sidecar", key: "isOlderShown" } as const, false)

export const register: Register = (on, options) => {
  const model = String(options.model)
  const follower = createFollower({
    self: "tasklist-sidecar",
    job: tasklistJob,
    model,
    effort: "low",
    timeout: timeoutAfter(9, "Task list update"),
    readTool: describeTool,
  })
  followSession(on, follower)
  drawSidecarPane(on, { command: "tasklist", title: "Task list" })

  on("session.start", async ($, e, next) => {
    attachSession($, follower, e, {
      load: () => read($, saved),
      update: change => update($, saved, change, { lasts: "transcript" }),
    })
    // Refused if the person has a command of that name. The pane still opens with the session.
    await $.command.register({ name: "tasklist", description: "Show the task list" }).catch(() => {})
    if (e.isInteractive) void openSidecarPane($)
    return next(e)
  })

  // The summary of a compaction can lose the list, so the main model gets it once.
  on("session.compact", { trigger: ["manual", "auto", "plugin"] }, async ($, e, next) => {
    const compacted = await next(e)
    if (e.agentId || "skip" in compacted) return compacted
    const text = formatCompactionContext((await read($, saved))?.data.list.tasks ?? [])
    if (!text) return compacted
    await $.session.append({ message: { type: "user", content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }] } })
    return compacted
  })

  on("ui.render", { plugin: "tasklist-sidecar", component: "card" }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const view = await read($, saved)
    const tasks = view?.data.list.tasks ?? []
    const { visible, older } = groupTasks(tasks)
    const isExpanded = await read($, isOlderShown)
    const row = (task: typeof tasks[number]) => (
      <Text dimColor={!isOpen(task)} wrap="truncate">{MARKS[task.status]} {task.subject}</Text>
    )
    return (
      <Box flexDirection="column">
        <Text bold>Tasks</Text>
        {!tasks.length && <Text dimColor>No tasks</Text>}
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
        <Text dimColor>{model}{view?.busy ? " · updating" : ""}</Text>
      </Box>
    )
  })
}
