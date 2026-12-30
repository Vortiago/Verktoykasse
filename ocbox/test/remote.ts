// Stand in for the host plugin with the production Git handler and a disposable upstream.
import { writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { gitRemote } from "../proxy/git.ts"

const [record, origin, branch] = process.argv.slice(2)
const serve = await gitRemote(join(record, "remote.git"), origin, branch)
const server = createServer((request, response) => {
  if (request.headers.authorization !== "Bearer fixture") return response.writeHead(403).end()
  if (request.method === "GET" && request.url === "/v1/model") {
    return response.end(JSON.stringify({ path: "/responses", limit: { context: 16000, output: 2000 },
      capabilities: { tools: true, input: ["text"], output: ["text"] } }))
  }
  serve(request, response).catch(() => response.writeHead(502).end())
})
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
await writeFile(join(record, "relay.json"), JSON.stringify({ port: (server.address() as AddressInfo).port, token: "fixture" }))
