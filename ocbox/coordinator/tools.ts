// Coordinator tools bind every read and the saved plan to the caller's session.
import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { assertPermission, checkTarget, invoke, thread, type Target } from "../threads.ts"
import { coordinatorCards, deliverSubmission } from "../questions/host.ts"
import { asksCurrentBranch, cardsFor, instructionEvidence, ownedThread, permitsAutomaticAnswer, submit, type Evidence } from "../questions/state.ts"
import { findWorkerModels } from "../worker-models.ts"

export const coordinatorTools = new Set(["list_threads", "thread_messages", "thread_review", "coordinator_plan", "answer_question"])
const maxPlanLength = 32_000
const views = ["changes", "pr", "diff", "comments"]

function result(value: unknown) {
  return { content: JSON.stringify(value) }
}

export async function registerCoordinatorTools(ctx: Plugin.Context, launcher: string, isCoordinator: (agent: string) => boolean) {
  async function authorise(call: ToolContext, action: string, target?: Target) {
    if (!isCoordinator(call.agent)) throw new Error(`${action} requires Coordinator`)
    if (target) checkTarget(target)
    await assertPermission(ctx, call, action, target?.worker ?? call.sessionID, target ?? {})
  }
  await ctx.tool.transform(editor => {
    editor.add({
      name: "answer_question",
      description: "Answer one open question from its sending thread as Coordinator. Quote the complete user decision (include the card code if its subject is shared), or cite 'Thread branch: …' when asked for the current checkout. Leave access and uncertain decisions to the user.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["worker", "session", "card", "option", "evidence"],
        properties: { ...thread, card: { type: "string" }, option: { type: "string" }, evidence: { type: "string" } },
      },
      async execute(input, call) {
        const { worker, session, card, option, evidence } = input as Target & { card: string, option: string, evidence: string }
        await authorise(call, "answer_question", { worker, session })
        const current = await ctx.session.get({ sessionID: call.sessionID })
        if (!current.agent || !isCoordinator(current.agent) || current.time.archived) throw new Error("Select Coordinator to answer as Coordinator")
        const owned = await ownedThread(call.sessionID, { worker, session })
        const question = (await cardsFor(owned)).find(item => item.id === card)
        if (!question || question.state !== "open" || question.needsUser || !question.options.includes(option)) {
          throw new Error("That question requires the user or is no longer open")
        }
        if (!permitsAutomaticAnswer(question, option)) throw new Error("Access decisions require the user")
        const excerpt = evidence?.trim()
        if (!excerpt || excerpt.length > 480) throw new Error("Quote the instruction that settles this choice")
        let verified: Evidence | undefined
        if (excerpt === `Thread branch: ${option}` && asksCurrentBranch(question.text)) {
          const current = await invoke(launcher, call, session, ["current-branch", worker])
          if (current.branch === option) verified = { kind: "branch", text: excerpt }
        } else {
          const history = await ctx.session.context({ sessionID: call.sessionID })
          const recent = history.slice(history.findLastIndex(message => message.type === "compaction") + 1)
          const instructions = recent.flatMap(message =>
            message.type === "user" && !message.metadata?.source ? [{ id: message.id, text: message.text }] : [])
          if (!instructions.some(message => message.text.trim() === excerpt)) {
            throw new Error("The quoted decision is absent from current user history")
          }
          const peers = (await coordinatorCards(call.sessionID)).map(item => item.card)
            .filter(item => item.id !== card && item.state !== "retired")
          verified = instructionEvidence(question, option, excerpt, instructions, peers)
        }
        if (!verified) throw new Error("No current, unambiguous instruction supports that choice")
        const id = await submit(owned, { key: `automatic:${card}`, choices: [{ id: card, option }], author: "coordinator", evidence: verified })
        if (id) await deliverSubmission(owned, id, call.signal)
        return result({ card, option, author: "coordinator" })
      },
    })
    editor.add({
      name: "list_threads",
      description: "List approved project names and your threads. Pass modelQuery to look up usable worker models in live OpenCode instead.",
      options: { codemode: false },
      input: { type: "object", additionalProperties: false, properties: {
        modelQuery: { type: "string", maxLength: 160, description: "Substring of the display name or exact ref; empty lists the first 30 matches." },
      } },
      async execute(input, call) {
        await authorise(call, "list_threads")
        const { modelQuery } = input as { modelQuery?: string }
        if (modelQuery !== undefined) {
          if (typeof modelQuery !== "string" || modelQuery.length > 160) throw new Error("Expected a model query of at most 160 characters")
          return result(await findWorkerModels(ctx, modelQuery.trim()))
        }
        return result(await invoke(launcher, call, "", ["overview"]))
      },
    })
    editor.add({
      name: "thread_messages",
      description: "Read the conversation with your thread, newest first, without tool logs. Pass cursor.next for older messages. Use thread_result for the full latest reply.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["worker", "session"],
        properties: { ...thread, cursor: { type: "string", minLength: 1, maxLength: 4096 } },
      },
      async execute(input, call) {
        const { worker, session, cursor } = input as Target & { cursor?: string }
        if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 4096 || cursor.includes("\0"))) {
          throw new Error("Expected a non-empty thread cursor")
        }
        await authorise(call, "thread_messages", { worker, session })
        const args = ["conversation", worker]
        if (cursor) args.push(cursor)
        return result(await invoke(launcher, call, session, args))
      },
    })
    editor.add({
      name: "thread_review",
      description: "Read your thread's local changes since launch (changes), GitHub PR and CI (pr), PR diff (diff) or inline review comments (comments). Use next as the offset for more text.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false, required: ["worker", "session", "view"],
        properties: { ...thread, view: { type: "string", enum: views }, offset: { type: "integer", minimum: 0 } },
      },
      async execute(input, call) {
        const { worker, session, view, offset = 0 } = input as Target & { view: string, offset?: number }
        if (!views.includes(view)) throw new Error(`Expected a review view: ${views.join(", ")}`)
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Expected a non-negative review offset")
        await authorise(call, "thread_review", { worker, session })
        return result(await invoke(launcher, call, session, ["review", worker, view, String(offset)]))
      },
    })
    editor.add({
      name: "coordinator_plan",
      description: "Read this session's private plan and decisions. Supply text to replace them. Keep credentials out of plans.",
      options: { codemode: false },
      input: {
        type: "object", additionalProperties: false,
        properties: { text: { type: "string", minLength: 1, maxLength: maxPlanLength } },
      },
      async execute(input, call) {
        const { text } = input as { text?: string }
        if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > maxPlanLength)) {
          throw new Error(`Expected a plan of 1 to ${maxPlanLength} characters`)
        }
        await authorise(call, "coordinator_plan")
        const key = `plan:${call.sessionID}`
        if (text === undefined) return result({ text: await ctx.storage.get(key) ?? "" })
        await ctx.storage.set(key, text)
        return result({ saved: true })
      },
    })
  })
}
