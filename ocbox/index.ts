// The ocfleet plugin supplies the Coordinator agent, thread tools and skill.
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"
import { registerDelivery } from "./background/delivery.ts"
import { registerCoordinator } from "./coordinator/agent.ts"
import { coordinatorChat } from "./questions/host.ts"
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
      if (!event.metadata?.source) await coordinatorChat(event.sessionID, event.messageID, event.prompt.text)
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
  },
})
