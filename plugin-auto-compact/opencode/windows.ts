// Keep OpenCode's native input limit and the turn-end settings on the same account.
import type { Context } from "@opencode/plugin/promise/plugin"
import type { Host } from "../core/compactor.js"
import { effectiveWindow } from "../core/limits.js"
import { matches, readSettings } from "../core/settings.js"

export function createWindows(ctx: Context, log: Host["log"]) {
  const subscribed = new Set<string>()
  const accounts = new Map<string, { credentialID?: string, method?: string }>()
  const settingsFor = readSettings(ctx.options, subscribed)
  const patterns = Object.keys(ctx.options.subscriptions ?? {}).map(pattern => pattern.split("/")[0].split("*"))
  const providers = new Map<string, Set<string>>()
  const hasInput = ctx.options.input || [ctx.options.models, ctx.options.subscriptions].some(rules =>
    Object.values(rules ?? {}).some(rule => typeof rule === "object" && rule !== null && "input" in rule))

  async function discover() {
    const { data } = await ctx.provider.list()
    for (const { id, integrationID = id } of data) {
      if (!patterns.some(parts => matches(parts, id))) continue
      const ids = providers.get(integrationID) ?? new Set<string>()
      ids.add(id)
      providers.set(integrationID, ids)
    }
  }

  async function refresh(integrationID: string) {
    let method: string | undefined
    let credentialID: string | undefined
    try {
      const connection = await ctx.integration.connection.active(integrationID)
      if (connection?.type === "credential") {
        credentialID = connection.id
        method = connection.method
      }
    } catch {
      // An unknown account must keep the ordinary limits. Lookup errors can contain account details.
      log({ event: "error", during: "account lookup", integrationID, error: "Using the default model limits" })
    }
    const oauth = method === "oauth"
    const changed = []
    for (const id of providers.get(integrationID) ?? []) {
      const previous = accounts.get(id)?.credentialID
      accounts.set(id, { credentialID, method })
      if (previous === credentialID && subscribed.has(id) === oauth) continue
      if (oauth) subscribed.add(id)
      else subscribed.delete(id)
      changed.push(id)
    }
    return changed
  }

  function matchesAccount(providerID: string, credentialID?: string) {
    return !accounts.has(providerID) || accounts.get(providerID)?.credentialID === credentialID
  }

  function accountFor(providerID: string) {
    const method = accounts.get(providerID)?.method
    if (method === "oauth") return "Subscription"
    if (method === "key") return "API key"
  }

  async function initialise() {
    if (patterns.length) {
      await discover()
      await Promise.all(Array.from(providers.keys(), refresh))
    }
    if (!hasInput) return
    await ctx.model.transform(editor => {
      for (const model of editor.list()) {
        const { input } = settingsFor(model)
        if (!input) continue
        // The built-in cap also reduces context to input plus output. Only restore room the catalogue allows.
        const source = editor.provider.get(model.providerID)?.models.get(model.id)?.limit
        if (!source?.context) continue
        const draft = editor.get(model.providerID, model.id)
        if (!draft) continue
        const limit = Math.min(input, effectiveWindow(source))
        draft.limit.input = limit
        draft.limit.context = Math.min(source.context, Math.max(draft.limit.context, limit + draft.limit.output))
      }
    })
  }

  async function start(signal: AbortSignal, accountChanged: (providerID: string) => void) {
    const ready = initialise()
    // A switch during the initial lookup must wait for the transform and then refresh it.
    async function followAccounts() {
      let reloadPending = false
      for await (const event of ctx.event.subscribe({ types: ["credential.switched", "credential.updated"], signal })) {
        await ready
        const { integrationID } = event.data
        if (!providers.has(integrationID)) await discover()
        const ids = providers.get(integrationID)
        if (!ids) continue
        const changed = await refresh(integrationID)
        if (signal.aborted) return
        for (const id of event.type === "credential.switched" ? ids : changed) accountChanged(id)
        if (!reloadPending && !changed.length) continue
        try {
          await ctx.model.reload()
          reloadPending = false
        } catch (error) {
          reloadPending = true
          log({ event: "error", during: "model reload", integrationID, error: String(error) })
        }
      }
    }
    if (patterns.length) void followAccounts().catch(error => {
      if (!signal.aborted) log({ event: "error", during: "account changes", error: String(error) })
    })
    await ready
  }
  return { settingsFor, matchesAccount, accountFor, start }
}
