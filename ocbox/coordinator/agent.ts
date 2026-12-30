// Coordinator is a selectable primary agent. The user's default agent and model stay unchanged.
import { readFile } from "node:fs/promises"
import { Agent, type Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { launcherPath } from "../threads.ts"
import { coordinatorTools, registerCoordinatorTools } from "./tools.ts"

const allowed = new Set([
  "question", "spawn_thread", "send_thread", "thread_result", "set_thread_resolution", ...coordinatorTools,
])

// The model sees synthetic messages as user input. Only the stored messages distinguish them.
async function canUseAgentTools(ctx: Plugin.Context, sessionID: ToolContext["sessionID"]) {
  try {
    if (!await ctx.storage.get(`coordinated:${sessionID}`)) return true
  } catch {
    // If the marker is unavailable, require evidence of a user prompt.
  }
  try {
    const messages = await ctx.session.context({ sessionID })
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (message.type === "idle" || message.type === "agent-switched") break
      if (message.type === "user" && !message.metadata?.source) return true
    }
  } catch {
    // If the history is unavailable, an automatic update must still have no tools.
  }
  return false
}

export async function registerCoordinator(ctx: Plugin.Context, launcher = launcherPath) {
  const instructions = await readFile(new URL("./instructions.md", import.meta.url), "utf8")
  let ownsAgent = false
  const isCoordinator = (agent: string) => ownsAgent && agent === "coordinator"
  await ctx.agent.transform(editor => {
    // Each registry rebuild starts with the user's configured agents.
    ownsAgent = !editor.get("coordinator")
    if (!ownsAgent) return
    editor.update("coordinator", agent => {
      agent.name = Agent.Name.make("Coordinator")
      agent.mode = "primary"
      agent.description = "Delegate work to isolated Podman threads and review their results."
      agent.system = instructions
      agent.permissions = [
        { action: "*", resource: "*", effect: "deny" },
        ...Array.from(allowed, action => ({ action, resource: "*", effect: "allow" as const })),
        { action: "spawn_thread", resource: "*:work", effect: "ask" },
      ]
    })
  })
  await registerCoordinatorTools(ctx, launcher, isCoordinator)

  // Switching to Build must not give an automatic update the tools of a new human turn.
  const automatic = new Set<string>()
  await ctx.session.hook("context", async event => {
    const { sessionID, tools } = event
    if (isCoordinator(event.agent)) {
      for (const name of Object.keys(tools)) if (!allowed.has(name)) delete tools[name]
      const key = `coordinated:${sessionID}`
      if (!await ctx.storage.get(key)) await ctx.storage.set(key, true)
      automatic.delete(sessionID)
      return
    }
    for (const name of coordinatorTools) delete tools[name]
    if (await canUseAgentTools(ctx, sessionID)) {
      automatic.delete(sessionID)
      return
    }
    automatic.add(sessionID)
    for (const name of Object.keys(tools)) delete tools[name]
    event.system.push({ type: "text", text: "Report the automatic update only. The user has switched away from Coordinator." })
  })
  await ctx.tool.hook("execute.before", event => {
    if (automatic.has(event.sessionID)) throw new Error("An automatic update cannot use tools after leaving Coordinator")
    if (isCoordinator(event.agent)) {
      if (!allowed.has(event.tool)) throw new Error(`Coordinator cannot use ${event.tool}`)
    } else if (coordinatorTools.has(event.tool)) {
      throw new Error(`${event.tool} requires Coordinator`)
    }
  })
}
