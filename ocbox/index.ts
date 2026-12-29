// One OpenCode plugin provides both the coordinator tools and the ocfleet skill.
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"
import { registerThreads } from "./threads.ts"

export default Plugin.define({
  id: "ocbox",
  async setup(ctx) {
    const path = fileURLToPath(new URL("./skills/ocfleet/SKILL.md", import.meta.url))
    const instructions = await readFile(path, "utf8")
    const launcher = fileURLToPath(new URL("./ocbox.sh", import.meta.url))
    await registerThreads(ctx, launcher)
    await ctx.skill.transform(editor => {
      if (editor.get("ocfleet")) return
      editor.add({
        id: Skill.ID.make("ocfleet"),
        name: Skill.Name.make("ocfleet"),
        description: "Use first when asked to use threads, coordinate work with ocfleet or manage ocbox workers. Delegate the whole task to Podman before exploring code.",
        path: Skill.Info.fields.path.make(path),
        content: `${instructions}\nRun launcher commands with \`bash '${launcher.replaceAll("'", "'\\''")}'\`.`,
      })
    })
  },
})
