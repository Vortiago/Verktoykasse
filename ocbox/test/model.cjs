// A loopback chat provider keeps test prompts inside the container.
const http = require("node:http")
const release = Promise.withResolvers()
const [item, firstToken] = process.argv.slice(1)
// Both sidecars use the same model. Each reads its own fields from this fixed reply.
const sidecarReply = JSON.stringify({
  headline: `Checking the ${item}`,
  pitch: `The worker checked the ${item}.`,
  changes: [{ op: "add", status: "completed", subject: `Check the ${item}`, evidence: `Reply with the token: ${firstToken}` }],
  review: [],
  waiting: "nobody",
})

http.createServer(async (request, response) => {
  if (request.url === "/release") release.resolve()
  if (request.method === "GET") return response.end("ready")
  let body = ""
  for await (const chunk of request) body += chunk
  const { messages, model, stream, tools, effort } = JSON.parse(body)
  let content = sidecarReply
  if (tools?.length) {
    const last = messages.at(-1)?.content
    const text = Array.isArray(last) ? last.map(part => part?.text).join(" ") : last
    const token = typeof text === "string" ? text.match(/token: ([\w-]+)/)?.[1] : undefined
    if (token?.startsWith("hold-")) await release.promise
    content = effort === "medium" ? `received ${token}` : `unexpected effort: ${effort}`
  }
  if (!stream) {
    response.writeHead(200, { "Content-Type": "application/json" })
    return response.end(JSON.stringify({ id: "test", object: "chat.completion", created: 1, model,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }))
  }
  const chunk = (delta, finish_reason = null) => {
    const data = { id: "test", object: "chat.completion.chunk", created: 1, model,
      choices: [{ index: 0, delta, finish_reason }] }
    response.write(`data: ${JSON.stringify(data)}\n\n`)
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" })
  chunk({ role: "assistant", content })
  chunk({}, "stop")
  response.end("data: [DONE]\n\n")
}).listen(7812, "127.0.0.1")
