// OpenCode 2 server plugin. Only the baseline runs before a tool. Reviews run off the event stream.
import type { Context } from "@opencode/plugin/promise/plugin"
import { SOURCE } from "./permissions.ts"
import { EVENTS, followTurns } from "./turns.ts"

// A reload can activate the new copy before OpenCode calls the old copy's cleanup.
const RUNNING = Symbol.for("clean-code-review.running")
const shared = globalThis as { [RUNNING]?: Map<string, AbortController> }

export default {
  id: SOURCE,
  async setup(ctx: Context) {
    const running = (shared[RUNNING] ??= new Map())
    const key = JSON.stringify([ctx.location.directory, ctx.location.workspaceID])
    running.get(key)?.abort()
    const controller = new AbortController()
    running.set(key, controller)
    const dispatch = await followTurns(ctx, controller.signal)
    void follow(ctx, controller.signal, dispatch)
    return () => {
      controller.abort()
      if (running.get(key) === controller) running.delete(key)
    }
  },
}

async function follow(ctx: Context, signal: AbortSignal, dispatch: Awaited<ReturnType<typeof followTurns>>) {
  try {
    for await (const event of ctx.event.subscribe({ types: [...EVENTS], signal })) {
      if (signal.aborted) break
      void dispatch(event)
    }
  } catch {
    if (!signal.aborted) console.warn("clean-code-review: the OpenCode event stream ended")
  }
}
