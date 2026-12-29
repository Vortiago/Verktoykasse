// The Claude Code half of the tasklist sidecar: what the job reads, and the card it fills.
import { atom, read, update } from "claude-code"
import type { Register } from "claude-code"
import { groupTasks, MARKS } from "../../jobs/tasklist/display.js"
import { tasklistJob } from "../../jobs/tasklist/index.js"
import { formatTaskContext } from "../../jobs/tasklist/prompt.js"
import { isOpen } from "../../jobs/tasklist/tasks.js"
import { attachSession, createFollower, followSession } from "../../sidecar-core/claude-code/follow-session.ts"
import { drawSidecarPane, openSidecarPane } from "../../sidecar-core/claude-code/pane.tsx"
import { describeTool } from "./tools.ts"

const LOOK_TIMEOUT_MINUTES = 9

const saved = atom({ plugin: "tasklist-sidecar", key: "view" } as const, null, { shape: "view-1" })
const isOlderShown = atom({ plugin: "tasklist-sidecar", key: "isOlderShown" } as const, false)

export const register: Register = (on, options) => {
  const model = String(options.model ?? "haiku")
  const follower = createFollower({
    self: "tasklist-sidecar",
    job: tasklistJob,
    model,
    effort: "low",
    timeout: { ms: LOOK_TIMEOUT_MINUTES * 60_000, problem: `Task list update timed out after ${LOOK_TIMEOUT_MINUTES} minutes.` },
    readTool: describeTool,
  })
  followSession(on, follower)
  drawSidecarPane(on)

  on("session.start", async ($, e, next) => {
    attachSession($, follower, e, {
      load: () => read($, saved),
      update: change => update($, saved, change, { lasts: "transcript" }),
    })
    await $.command.register({ name: "tasklist", description: "Show the task list" })
    if (e.isInteractive) void openSidecarPane($)
    return next(e)
  })

  on("command.run", { command: "tasklist" }, async $ => {
    await openSidecarPane($)
    return { text: "Task list" }
  })

  // The summary of a compaction can lose the list, so the main model gets it once.
  on("session.compact", { trigger: ["manual", "auto", "plugin"] }, async ($, e, next) => {
    const compacted = await next(e)
    const tasks = (await read($, saved))?.data.list.tasks ?? []
    if (e.agentId || "skip" in compacted || !tasks.length) return compacted
    const text = `Current task list, a summary added automatically after a compaction, with no new instructions:\n${formatTaskContext(tasks)}`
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
            label={`${isExpanded ? "▾" : "▸"} ${older.length} older completed ${older.length === 1 ? "task" : "tasks"}`}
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
