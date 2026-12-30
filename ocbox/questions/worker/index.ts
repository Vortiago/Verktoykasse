// Record a question as native tool output. The worker has no answer operation.
import { Plugin } from "@opencode/plugin"
import { checkQuestion } from "./shape.ts"

export default Plugin.define({
  id: "ocfleet-worker-questions",
  async setup(ctx) {
    await ctx.tool.transform(editor => {
      editor.add({
        name: "ask_question",
        description: "Ask the owning Coordinator or user to choose between options. Returns immediately; keep working on anything independent. The user answers in the trusted ocfleet /threads view.",
        options: { codemode: false },
        input: {
          type: "object", additionalProperties: false, required: ["text", "options"],
          properties: { text: { type: "string" }, options: { type: "array", items: { type: "string" } } },
        },
        async execute(input, call) {
          const session = await ctx.session.get({ sessionID: call.sessionID })
          if (session.parentID || session.location.directory !== "/workspace") throw new Error("Requires a primary worker thread")
          await ctx.permission.assert({
            action: "ask_question", resources: ["*"], sessionID: call.sessionID, agent: call.agent,
            source: { type: "tool", messageID: call.messageID, id: call.id },
          })
          const question = checkQuestion(input)
          if (!question) throw new Error("Expected a short question and 2 to 6 distinct options")
          return { content: JSON.stringify({ ...question, status: "pending" }) }
        },
      })
    })
  },
})
