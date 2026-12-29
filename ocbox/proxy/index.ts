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
import { pullRequest } from "./pull-request.ts"
import { fetchPage, packageURL, publicRead, search } from "./web.ts"

async function start(ctx: Plugin.Context, record: string) {
  const { repository, model: ref, reviewModel, searxng, draftPR } = JSON.parse(await readFile(join(record, "route.json"), "utf8"))
  const model = Model.Ref.parse(ref)
  if (model.providerID !== "openai" || !model.variant) throw new Error("Expected openai/model#effort")
  const selection = { ...model, variant: model.variant }
  const { data: inventory } = await ctx.model.list()
  const entry = inventory.find(item => item.providerID === model.providerID && item.id === model.id && item.capabilities.tools)
  if (!entry) throw new Error(`Host model unavailable for tools: ${model.providerID}/${model.id}`)
  if (!entry.variants.some(variant => variant.id === selection.variant)) throw new Error(`Unsupported host effort: ${model.variant}`)
  if (repository && (typeof repository !== "string" || !/^[\w-]+\/[\w-][\w.-]*$/.test(repository))) throw new Error("Expected a GitHub owner/repository")
  const branch = `ocfleet/${basename(record).slice(6)}`
  const remote = repository && await gitRemote(join(record, "remote.git"), `https://github.com/${repository}.git`, branch)
  const draft = repository && draftPR === true && pullRequest(repository, branch)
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
      if (request.method === "POST" && request.url === "/v1/responses") {
        // Leave room for the thread, its two sidecars and an overlapping maintenance request.
        if (generations >= 4) return response.writeHead(429).end("Too many model requests")
        generations++
        try {
          await infer(ctx, selection, request, response)
        } finally {
          generations--
        }
      } else if (remote && request.url?.startsWith("/repo.git/")) {
        await remote(request, response)
      } else if (draft && request.url === "/pull-request") {
        await draft(request, response)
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
