// Admit reports only to the worker's original restricted Coordinator.
import type { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { hostAPI } from "./host.ts"
import { binding, sameBinding, sessionID, workerID } from "./records.ts"
import { reconcile } from "./reconcile.ts"

const Reports = Rpc.define({
  id: "ocfleet-reports",
  methods: {
    reconcile: {
      input: {
        type: "object", additionalProperties: false, required: ["worker", "session", "owner"],
        properties: {
          worker: { type: "string" },
          session: { type: "string" },
          owner: { type: "string" },
        },
      },
      output: { type: "object", required: ["status"], properties: { status: { type: "string" } } },
    },
  },
  events: {},
})

export async function registerDelivery(ctx: Plugin.Context, isCoordinator: (agent: string) => boolean) {
  const running = new Set<string>()
  await ctx.rpc.register(Reports, {
    async reconcile(input, { signal }) {
      const { worker, session, owner } = input as { worker: string, session: string, owner: string }
      if (!workerID.test(worker) || !sessionID.test(session) || !sessionID.test(owner)) return { status: "stale" }
      if (running.has(worker)) return { status: "running" }
      running.add(worker)
      try {
        const thread = await binding(worker, owner)
        if (!thread || thread.owner !== owner || thread.session !== session) return { status: "stale" }
        const target = await ctx.session.get({ sessionID: owner })
        if (target.location.directory !== ctx.location.directory || target.time.archived || target.parentID) {
          return { status: "stale" }
        }
        const eligible = async () => {
          // Refresh the registry and the original session immediately before admission.
          await ctx.agent.list()
          if (!await ctx.storage.get(`coordinated:${owner}`) || !sameBinding(await binding(worker), thread)) return false
          const latest = await ctx.session.get({ sessionID: owner })
          return latest.id === owner && latest.location.directory === target.location.directory &&
            !latest.time.archived && !latest.revert && !!latest.agent && isCoordinator(latest.agent)
        }
        const status = await reconcile(thread, eligible, async (body, retry) => {
          if (!await eligible()) return false
          // The context guard also checks the actual dispatch agent: a switch may race this read.
          const message = { ...body, sessionID: owner, resume: true }
          const result = await ctx.session.synthetic(message, { signal })
          if (result.id !== body.id || result.sessionID !== owner) return false
          const inbox = `/api/session/${owner}/inbox`
          const { data } = await hostAPI("get", inbox, signal)
          if (!data.some((item: { id: string }) => item.id === body.id)) return true

          // A host restart can leave steer pending while the session is idle. A duplicate POST
          // returns the original admission without waking it. Remove only our undelivered item,
          // then retry the same ID. If it arrived meanwhile, DELETE is a no-op and POST deduplicates.
          if (retry && !(await hostAPI("get", "/api/session/active", signal)).data[owner] && await eligible()) {
            await hostAPI("delete", `${inbox}/${body.id}`, signal)
            if (await eligible()) await ctx.session.synthetic(message, { signal })
          }
          return false
        }, signal)
        return { status }
      } catch {
        return { status: "unavailable" }
      } finally {
        running.delete(worker)
      }
    },
  })
}
