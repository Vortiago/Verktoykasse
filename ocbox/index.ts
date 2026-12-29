// Register the coordinator skill for the lifetime of the OpenCode plugin.
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"

export default Plugin.define({
  id: "ocbox",
  async setup(ctx) {
    const path = fileURLToPath(new URL("./skills/ocfleet/SKILL.md", import.meta.url))
    const instructions = await readFile(path, "utf8")
    const launcher = fileURLToPath(new URL("./ocbox.sh", import.meta.url)).replaceAll("'", "'\\''")
    await ctx.skill.transform(editor => {
      if (editor.get("ocfleet")) return
      editor.add({
        id: Skill.ID.make("ocfleet"),
        name: Skill.Name.make("ocfleet"),
        description: "Use first when asked to use threads, coordinate work with ocfleet or manage ocbox workers. Delegate the whole task to Podman before exploring code.",
        path: Skill.Info.fields.path.make(path),
        content: `${instructions}\nRun the commands above from the target Git project with \`bash '${launcher}'\`.`,
      })
    })
  },
})
