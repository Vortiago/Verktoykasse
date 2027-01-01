// The ocfleet plugin supplies the Coordinator agent, thread tools and skill.
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"
import { registerDelivery } from "./background/delivery.ts"
import { registerCoordinator } from "./coordinator/agent.ts"
import { chatCandidateKey } from "./questions/host.ts"
import { coordinatorCandidate } from "./questions/state.ts"
import { startReviewWatcher } from "./review/watch.ts"
import { launcherPath, registerThreads } from "./threads.ts"

export default Plugin.define({
  id: "ocbox",
  async setup(ctx) {
    const path = fileURLToPath(new URL("./skills/ocfleet/SKILL.md", import.meta.url))
    const instructions = await readFile(path, "utf8")
    const { isCoordinator, answerID } = await registerCoordinator(ctx)
    await registerThreads(ctx, launcherPath, answerID)
    await registerDelivery(ctx, isCoordinator)
    await ctx.session.hook("prompt", async event => {
      // The prompt hook runs before admission. Mark a candidate; only the model
      // context of the admitted native user message may settle or dispatch it.
      if (event.metadata) delete event.metadata[chatCandidateKey]
      if (event.metadata?.source || !coordinatorCandidate(event.prompt.text)) return
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
      if (session?.agent && isCoordinator(session.agent) && !session.time.archived) {
        event.metadata = { ...event.metadata, [chatCandidateKey]: event.messageID }
      }
    })
    await ctx.skill.transform(editor => {
      if (editor.get("ocfleet")) return
      editor.add({
        id: Skill.ID.make("ocfleet"),
        name: Skill.Name.make("ocfleet"),
        description: "Use first when asked to use threads, coordinate work with ocfleet or manage ocbox workers. Delegate the whole task to Podman before exploring code.",
        path: Skill.Info.fields.path.make(path),
        content: `${instructions}\nRun launcher commands with \`bash '${launcherPath.replaceAll("'", "'\\''")}'\`.`,
      })
    })
    return startReviewWatcher()
  },
})
