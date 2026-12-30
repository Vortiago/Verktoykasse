// The Claude Code half of the tasklist sidecar: what the job reads, and the card it fills.
import { atom, read, update } from "claude-code"
import type { Register } from "claude-code"
import { groupTasks, MARKS, olderLabel } from "../jobs/tasklist/display.js"
import { tasklistJob } from "../jobs/tasklist/index.js"
import { formatCompactionContext, statusRequest } from "../jobs/tasklist/prompt.js"
import { isOpen } from "../jobs/tasklist/tasks.js"
import { createSendAction } from "../send-open.ts"
import { attachSession, createFollower, followSession } from "../sidecar-core/claude-code/follow-session.ts"
import { drawSidecarPane, openSidecarPane } from "../sidecar-core/claude-code/pane.tsx"
import { timeoutAfter } from "../sidecar-core/sidecar.js"
import { describeTool } from "./tools.ts"
import type { TaskListView } from "./types.d.ts"

const saved = atom({ plugin: "tasklist-sidecar", key: "view" } as const, null, { shape: "view-1" })
const isOlderShown = atom({ plugin: "tasklist-sidecar", key: "isOlderShown" } as const, false)
const tasksOf = (view: TaskListView | null) => view?.data.list.tasks ?? []

export const register: Register = (on, options) => {
  const model = String(options.model)
  let send = createSendAction()
  const follower = createFollower({
    self: "tasklist-sidecar",
    job: tasklistJob,
    model,
    effort: "low",
    timeout: timeoutAfter(9, "Task list update"),
    hasPendingPrompt: () => send.sending,
    onForget: () => { send = createSendAction() },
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
    const text = formatCompactionContext(tasksOf(await read($, saved)))
    if (!text) return compacted
    await $.session.append({ message: { type: "user", content: [{ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }] } })
    return compacted
  })

  on("ui.render", { plugin: "tasklist-sidecar", component: "card" }, async ($, e) => {
    const forSession = send
    const redraw = () => { if (send === forSession) $.ui.invalidate("ui.render") }
    const { Box, Button, Text } = $.ui.resolve(e)
    const view = await read($, saved)
    const tasks = tasksOf(view)
    const { visible, older } = groupTasks(tasks)
    const isExpanded = await read($, isOlderShown)
    const row = (task: typeof tasks[number]) => (
      <Text dimColor={!isOpen(task)} wrap="truncate">{MARKS[task.status]} {task.subject}</Text>
    )
    async function submit() {
      try {
        const request = statusRequest(tasksOf(await read($, saved)))
        if (forSession !== send) return false
        if (!request) {
          $.ui.toast("No open tasks to send.")
          return false
        }
        const result = await $.prompt.submit({ text: request.text })
        if (forSession !== send) return false
        const accepted = result.drop === undefined
        $.ui.toast(accepted ? "Requested a status update." : "Could not send open tasks.")
        return accepted
      } catch {
        if (forSession === send) $.ui.toast("Could not send open tasks.")
        return false
      }
    }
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
        <Text dimColor>{model}</Text>
        <Box gap={1}>
          {view?.busy
            ? <Text dimColor>Updating…</Text>
            : <Button key="refresh" label="Refresh" onPress={() => follower.refresh()} />}
          {forSession.sending
            ? <Text dimColor>Sending…</Text>
            : tasks.some(isOpen) && <Button key="send-open" label="Send open tasks" onPress={() => forSession.run(submit, redraw)} />}
        </Box>
      </Box>
    )
  })
}
