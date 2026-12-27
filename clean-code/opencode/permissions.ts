// Only already allowed project reads can supply a review. A lookup must never ask the user.
import { realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import type { SessionInfo } from "@opencode/client"
import type { Context } from "@opencode/plugin/promise/plugin"
import { ReviewRPC } from "./rpc.ts"

export const SOURCE = ReviewRPC.id
// Each assertion also runs the other installed permission hooks.
const PARALLEL_CHECKS = 8

export function eligible(session: SessionInfo, directory: string): session is SessionInfo & { agent: "build" } {
  return session.agent === "build" && !session.parentID && session.location.directory === directory &&
    session.time.archived === undefined && !session.revert
}

export async function refusePrompts(ctx: Context) {
  await ctx.permission.hook("evaluate", event => {
    if (event.metadata?.source === SOURCE && event.effect === "ask") event.effect = "deny"
  })
}

function matcher(pattern: string) {
  const expression = pattern.replaceAll("\\", "/").replace(/[.+^${}()|[\]]/g, "\\$&")
    .replaceAll("*", ".*").replaceAll("?", ".")
  const regex = new RegExp(`^${expression}$`, process.platform === "win32" ? "si" : "s")
  return (value: string) => regex.test(value.replaceAll("\\", "/"))
}

export function inside(folder: string, target: string) {
  const name = relative(folder, target)
  return name.split(sep)[0] !== ".." && !isAbsolute(name)
}

function resourcesFor(directory: string, canonical: string, root: string, path: string) {
  const target = join(root, path)
  if (!inside(canonical, target) || !inside(root, target)) return []
  const names = new Set<string>()
  for (let entry = target; ; entry = dirname(entry)) {
    const local = relative(canonical, entry)
    if (!local) break
    if (local.split(sep).some(part => part.startsWith("."))) return []
    names.add(local)
    names.add(entry)
    names.add(join(directory, local))
    if (entry !== root && inside(root, entry)) names.add(relative(root, entry))
  }
  return [...names]
}

async function checkFiles(paths: string[], check: (path: string) => Promise<boolean>) {
  const permitted: string[] = []
  for (let i = 0; i < paths.length; i += PARALLEL_CHECKS) {
    const batch = paths.slice(i, i + PARALLEL_CHECKS)
    const results = await Promise.all(batch.map(check))
    permitted.push(...batch.filter((_, i) => results[i]))
  }
  return permitted
}

export function accessFor(ctx: Context, sessionID: string) {
  const { directory } = ctx.location
  return async (root: string, paths: string[], signal?: AbortSignal, symbol?: string) => {
    if (!paths.length) return []
    signal?.throwIfAborted()
    const session = await ctx.session.get({ sessionID })
    if (!eligible(session, directory)) return []
    const [{ data }, canonical] = await Promise.all([ctx.agent.get({ agentID: session.agent }), realpath(directory)])
    const rules = [...data.permissions, ...(session.permissions ?? [])].map(({ action, resource, effect }) =>
      ({ action: matcher(action), resource: matcher(resource), effect }))
    const allowed = (action: string, name: string) =>
      rules.findLast(rule => rule.action(action) && rule.resource(name))?.effect === "allow"
    const permitted = async (action: string, resources: string[]) => {
      signal?.throwIfAborted()
      try {
        await ctx.permission.assert({ action, resources, sessionID, agent: session.agent, metadata: { source: SOURCE } })
        return true
      } catch {
        return false // OpenCode can still refuse an allowed path through a hard policy.
      }
    }

    if (symbol && (!allowed("grep", symbol) || !await permitted("grep", [symbol]))) return []
    return checkFiles(paths, async path => {
      const names = resourcesFor(directory, canonical, root, path)
      return names.length > 0 && names.every(name => allowed("read", name) && allowed("glob", name)) &&
        await permitted("read", names) && await permitted("glob", names)
    })
  }
}

export type Access = ReturnType<typeof accessFor>
