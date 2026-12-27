// The test loads this permission plugin after the reviewer to require approval for a search.
import type { Context } from "@opencode/plugin/promise/plugin"

export default {
  id: "ask-for-search",
  async setup(ctx: Context) {
    await ctx.permission.hook("evaluate", event => {
      if (event.action === "grep" && event.effect === "allow") event.effect = "ask"
    })
  },
}
