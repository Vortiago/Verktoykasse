// Coordinator is a selectable primary agent. The user's default agent and model stay unchanged.
import { readFile } from "node:fs/promises"
import { Agent, type Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { reportSource } from "../background/records.ts"
import { alreadyForwarded, chatCandidateKey, coordinatorChat } from "../questions/host.ts"
import { launcherPath, type Target } from "../threads.ts"
import { coordinatorTools, registerCoordinatorTools } from "./tools.ts"

const allowed = new Set([
  "question", "spawn_thread", "send_thread", "thread_result", "set_thread_resolution", ...coordinatorTools,
])

async function activeReports(ctx: Plugin.Context, sessionID: ToolContext["sessionID"]) {
  const history = await ctx.session.context({ sessionID })
  const reports = []
  let human = false
  const prompts: { id: string, text: string, at: number }[] = []
  let boundary = ""
  let afterSwitch = true
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    if (message.type === "idle") {
      boundary ||= message.id
      break
    }
    if (message.type === "agent-switched" && afterSwitch) {
      boundary = message.id
      afterSwitch = false
    }
    if (afterSwitch && message.type === "user" && !message.metadata?.source) {
      human = true
      if (message.metadata?.[chatCandidateKey] === message.id && message.time) {
        prompts.push({ id: message.id, text: message.text, at: message.time.created })
      }
    }
    if (message.type === "synthetic" && message.metadata?.source === reportSource) reports.push(message)
  }
  return { reports, human, prompts: prompts.reverse(), boundary }
}

function sameText(a: string, b: string) {
  const normalize = (text: string) => text.trim().replace(/\r\n/g, "\n").replace(/[.!]$/, "")
  return normalize(a) === normalize(b)
}

function replyTo(reports: Awaited<ReturnType<typeof activeReports>>["reports"], target: Partial<Target>) {
  const report = reports.find(message => message.metadata?.worker === target.worker && message.metadata?.session === target.session)
  const { reply, event, at } = report?.metadata ?? {}
  if (report && reply === true && typeof event === "string" && typeof at === "number") return { id: report.id, event, at }
}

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
      ]
    })
  })
  await registerCoordinatorTools(ctx, launcher, isCoordinator)

  function guardReport(event: SessionContext, turn: Awaited<ReturnType<typeof activeReports>>) {
    if (turn.reports.length && !turn.human) throw new Error("Thread reports cannot start work outside Coordinator")
    event.messages = event.messages.filter(message => message.metadata?.source !== reportSource)
  }
  await ctx.session.hook("compaction", async event => {
    if (!isCoordinator(event.agent) && event.messages.some(message => message.metadata?.source === reportSource)) {
      guardReport(event, await activeReports(ctx, event.sessionID))
    }
  })

  // Switching to Build must not give an automatic update the tools of a new human turn.
  const automatic = new Set<string>()
  const forwarded = new Map<string, { boundary: string, prompts: Map<string, Promise<Set<string>>> }>()
  await ctx.session.hook("context", async event => {
    const { sessionID, tools } = event
    const candidate = isCoordinator(event.agent) &&
      event.messages.some(message => message.role === "user" && message.metadata?.[chatCandidateKey])
    const turn = candidate || Object.hasOwn(tools, "spawn_thread") || event.messages.some(message => message.metadata?.source === reportSource)
      ? await activeReports(ctx, sessionID) : undefined
    if (!turn?.human) delete tools.spawn_thread
    if (isCoordinator(event.agent)) {
      if (candidate && turn?.prompts.length) {
        let cache = forwarded.get(sessionID)
        if (cache?.boundary !== turn.boundary) {
          if (forwarded.size >= 128) forwarded.delete(forwarded.keys().next().value!)
          cache = { boundary: turn.boundary, prompts: new Map() }
          forwarded.set(sessionID, cache)
        }
        for (const prompt of turn.prompts) {
          if (!cache.prompts.has(prompt.id)) {
            cache.prompts.set(prompt.id, coordinatorChat(sessionID, prompt.id, prompt.text, prompt.at).catch(() => new Set<string>()))
          }
          const targets = await cache.prompts.get(prompt.id)
          if (targets?.size) event.system.push({ type: "text",
            text: `The host already forwarded human message ${prompt.id} to ${[...targets].join(", ")}. Do not resend it. Distinct follow-ups are allowed.` })
        }
      }
      const reportOnly = turn?.reports.length && !turn.human
      const canAnswer = turn?.reports.some(message => message.metadata?.reply === true)
      const hasCards = turn?.reports.some(message => Array.isArray(message.metadata?.cards) && message.metadata.cards.length)
      for (const name of Object.keys(tools)) {
        const reportTool = (name === "send_thread" && canAnswer && !hasCards) || (name === "answer_question" && hasCards)
        if (!allowed.has(name) || (reportOnly && !reportTool)) {
          delete tools[name]
        }
      }
      const key = `coordinated:${sessionID}`
      if (!await ctx.storage.get(key)) await ctx.storage.set(key, true)
      automatic.delete(sessionID)
      return
    }
    if (turn) guardReport(event, turn)
    for (const name of coordinatorTools) delete tools[name]
    if (await canUseAgentTools(ctx, sessionID)) {
      automatic.delete(sessionID)
      return
    }
    automatic.add(sessionID)
    for (const name of Object.keys(tools)) delete tools[name]
    event.system.push({ type: "text", text: "Report the automatic update only. The user has switched away from Coordinator." })
  })
  await ctx.tool.hook("execute.before", async event => {
    if (automatic.has(event.sessionID)) throw new Error("An automatic update cannot use tools after leaving Coordinator")
    if (event.tool === "spawn_thread") {
      if (!(await activeReports(ctx, event.sessionID)).human) throw new Error("Launching a thread requires a user prompt in the current turn")
      return // spawn_thread still checks the host's permission rules before launch.
    }
    if (isCoordinator(event.agent)) {
      if (!allowed.has(event.tool)) throw new Error(`Coordinator cannot use ${event.tool}`)
      const turn = await activeReports(ctx, event.sessionID)
      if (event.tool === "send_thread") {
        const input = event.input as { text?: unknown } | undefined
        if (typeof input?.text === "string") {
          const cache = forwarded.get(event.sessionID)
          for (const prompt of turn.prompts) {
            if (!sameText(input.text, prompt.text)) continue
            const targets = cache?.boundary === turn.boundary ? await cache.prompts.get(prompt.id) : undefined
            if (targets ? targets.size > 0 : await alreadyForwarded(event.sessionID, prompt.id)) {
              throw new Error("The host already forwarded this human answer")
            }
          }
        }
      }
      if (!turn.human && event.tool === "answer_question") {
        const input = event.input as Partial<Target & { card: string }> | undefined
        const sent = turn.reports.some(message =>
          input && typeof input.card === "string" && message.metadata?.worker === input.worker && message.metadata?.session === input.session &&
          Array.isArray(message.metadata?.cards) && message.metadata.cards.includes(input.card))
        if (!sent) throw new Error("An automatic answer requires a question in the current report")
      } else if ((turn.reports.length || event.tool === "send_thread") && !turn.human &&
          (event.tool !== "send_thread" || !event.input || !replyTo(turn.reports, event.input as Partial<Target>))) {
        throw new Error("An automatic thread report can only be answered in its sending thread")
      }
    } else if (coordinatorTools.has(event.tool)) {
      throw new Error(`${event.tool} requires Coordinator`)
    } else if (event.tool === "send_thread" && !(await activeReports(ctx, event.sessionID)).human) {
      throw new Error("Sending a follow-up outside Coordinator requires a user prompt")
    }
  })
  return {
    isCoordinator,
    async answerID(call: ToolContext, target: Target) {
      if (!isCoordinator(call.agent)) return
      const { reports, human } = await activeReports(ctx, call.sessionID)
      if (human) return
      const answer = replyTo(reports, target)
      if (!answer) throw new Error("An automatic follow-up requires a current thread report")
      return answer
    },
  }
}
