// One private OpenCode location serves one worker. No project code runs here.
import { Model, Plugin } from "@opencode/plugin"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile, realpath, rename, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { gitRemote } from "./git.ts"
import { infer } from "./model.ts"
import { isWorkerModel } from "../model-ref.ts"
import { inferencePath, workerInferencePath } from "../worker-models.ts"
import { pullRequest } from "./pull-request.ts"
import { reviewRequestEndpoint } from "./review-request.ts"
import { fetchPage, packageURL, publicRead, search } from "./web.ts"

async function start(ctx: Plugin.Context, record: string) {
  const { repository, model: ref, reviewModel, searxng, draftPR } = JSON.parse(await readFile(join(record, "route.json"), "utf8"))
  if (!isWorkerModel(ref)) throw new Error("Expected provider/model#effort")
const model = Model.Ref.parse(ref)
  if (!model.variant) throw new Error("Expected a model effort")
  const variant = model.variant
  const http = { transport: "http", encoding: "none" } as const
  await ctx.provider.transform(editor => {
    const source = editor.get(model.providerID)
    if (inferencePath(source?.models.get(model.id)?.package ?? source?.provider.package) !== "/responses") return
    // The host account stays native; only this private location uses the relay's HTTP encoding.
    editor.update(model.providerID, provider => {
      provider.settings = { ...provider.settings, ...http }
    })
  })
  async function loadSelection() {
    const { data: inventory } = await ctx.model.list()
    if (!inventory.length) return { error: "host model inventory is empty", retry: true }
    const entry = inventory.find(item => item.providerID === model.providerID && item.id === model.id)
    if (!entry?.enabled) return { error: "host model is unknown or disabled" }
    if (!entry.capabilities.tools) return { error: "host model does not support tools" }
    const effort = entry.variants.find(item => item.id === variant)
    if (!effort) return { error: "host model does not offer the requested effort" }
    const { data: provider } = await ctx.provider.get({ providerID: model.providerID })
    const path = workerInferencePath(entry, effort, provider)
    if (!path) {
      return { error: "host model does not use a supported HTTP inference protocol (uncompressed Chat Completions or Responses)" }
    }
    const { modelID: wireID, limit, capabilities } = entry
    return { wireID, path, shape: { path, limit, capabilities: {
      tools: true, input: capabilities.input.filter(media => media === "text" || media === "image"), output: ["text"],
    } } }
  }
  // The SDK has no single-model read. Keep only this route's selection until the native inventory rebuilds.
  let selection: ReturnType<typeof loadSelection> | undefined
  await ctx.model.transform(editor => {
    selection = undefined
    const entry = editor.get(model.providerID, model.id)
    if (!entry || inferencePath(entry.package ?? editor.provider.get(model.providerID)?.provider.package) !== "/responses") return
    editor.update(model.providerID, model.id, item => {
      item.settings = { ...item.settings, ...http }
      const effort = item.variants.find(item => item.id === variant)
      if (effort) effort.settings = { ...effort.settings, ...http }
    })
  })
  async function selectedModel() {
    const pending = selection ??= loadSelection()
    let ready = false
    try {
      const result = await pending
      ready = !!result.shape
      return result
    } finally {
      if (!ready && selection === pending) selection = undefined
    }
  }
  if (repository && (typeof repository !== "string" || !/^[\w-]+\/[\w-][\w.-]*$/.test(repository))) throw new Error("Expected a GitHub owner/repository")
  const branch = `ocfleet/${basename(record).slice(6)}`
  const remote = repository && await gitRemote(join(record, "remote.git"), `https://github.com/${repository}.git`, branch)
  const draft = repository && draftPR === true && pullRequest(repository, branch)
  const requestReview = repository && reviewRequestEndpoint(record, repository)
  const ready = join(record, "relay.json")
  const previous = existsSync(ready) ? JSON.parse(await readFile(ready, "utf8")) : undefined
  const token = previous?.token ?? randomBytes(32).toString("hex")
  const review = async (prompt: string) => {
    if (!reviewModel) throw new Error("Web review is disabled")
    const signal = AbortSignal.timeout(60_000)
    try {
      const answer = await ctx.experimental.generate.text({ model: Model.Ref.parse(reviewModel), prompt }, { signal })
      return answer.text
    } catch (error) {
      signal.throwIfAborted()
      throw error
    }
  }
  let generations = 0
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}` || !existsSync(ready)) {
      response.writeHead(403).end()
      return
    }
    try {
      if (request.method === "GET" && request.url === "/v1/model") {
        // The launcher needs only this worker's adapter shape, never host settings.
        const selected = await selectedModel()
        return response.end(JSON.stringify(selected.shape ?? selected))
      } else if (request.method === "POST" && (request.url === "/v1/responses" || request.url === "/v1/chat/completions")) {
        // Leave room for the thread, its two sidecars and an overlapping maintenance request.
        if (generations >= 4) return response.writeHead(429).end("Too many model requests")
        generations++
        try {
          const selected = await selectedModel()
          if (!selected.shape) return response.writeHead(503).end(selected.error)
          if (request.url !== `/v1${selected.path}`) return response.writeHead(404).end()
          await infer(ctx, { ...model, variant, wireID: selected.wireID }, selected.path, request, response)
        } finally {
          generations--
        }
      } else if (remote && request.url?.startsWith("/repo.git/")) {
        await remote(request, response)
      } else if (draft && request.url === "/pull-request") {
        await draft(request, response)
      } else if (requestReview && request.url === "/pull-request/review") {
        await requestReview(request, response)
      } else if (request.method === "GET" && request.url?.startsWith("/fetch?")) {
        const value = new URLSearchParams(request.url.slice(7)).get("url") ?? ""
        await fetchPage(value, review, response)
      } else if (request.method === "GET" && request.url?.startsWith("/search?")) {
        const query = new URLSearchParams(request.url.slice(8)).get("q") ?? ""
        await search(searxng, query, review, response)
      } else if (request.method === "GET") {
        const url = packageURL(request.url ?? "")
        if (url) await publicRead(url, response)
        else response.writeHead(403).end()
      } else response.writeHead(404).end()
    } catch {
      if (!response.headersSent) response.writeHead(502).end("Worker proxy request failed")
      else if (!response.writableEnded) response.destroy()
    }
  })
  // npm opens several connections for parallel tarball downloads.
  server.maxConnections = 64
  const close = () => {
    server.close()
    server.closeAllConnections()
  }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(previous?.port ?? 0, "127.0.0.1", resolve)
    })
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Expected a loopback port")
    await writeFile(`${ready}.tmp`, JSON.stringify({ port: address.port, token }), { mode: 0o600 })
    await rename(`${ready}.tmp`, ready)
  } catch (error) {
    close()
    throw error
  }
  const timer = setInterval(() => {
    if (!existsSync(ready)) {
      clearInterval(timer)
      close()
    }
  }, 5000)
  timer.unref()
  return () => { clearInterval(timer); close() }
}

export default Plugin.define({
  id: "ocfleet-worker-proxy",
  async setup(ctx) {
    const root = join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "ocbox")
    const location = await realpath(ctx.location.directory)
    const record = dirname(location)
    if (basename(location) !== "relay" || !/^ocbox-[A-Za-z0-9]{8}$/.test(basename(record)) ||
        dirname(record) !== await realpath(root)) throw new Error("Expected a private ocbox worker location")
    try {
      return await start(ctx, record)
    } catch (error) {
      await writeFile(join(record, "relay.error"), error instanceof Error ? error.message : "Could not start the worker proxy")
      throw error
    }
  },
})
