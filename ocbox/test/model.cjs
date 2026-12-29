// A loopback chat provider keeps test prompts inside the container.
const http = require("node:http")
const release = Promise.withResolvers()

http.createServer(async (request, response) => {
  if (request.url === "/release") release.resolve()
  if (request.method === "GET") return response.end("ready")
  let body = ""
  for await (const chunk of request) body += chunk
  const { messages, model, stream } = JSON.parse(body)
  const prompt = JSON.stringify(messages.at(-1))
  const token = prompt.match(/token: ([\w-]+)/)?.[1]
  const item = prompt.includes("yellow-812") ? "yellow token" : "token"
  let content = `received ${token}`
  if (prompt.includes("Write an elevator pitch")) {
    content = JSON.stringify({ headline: `Checking the ${item}`, pitch: `The worker checked the ${item}.` })
  } else if (prompt.includes("You keep the task list")) {
    const changes = prompt.includes("[completed]") ? [] : [
      { op: "add", status: "completed", subject: `Check the ${item}`, evidence: "Reply with the token" },
    ]
    content = JSON.stringify({ changes, review: [], waiting: "nobody" })
  } else if (token?.startsWith("hold-")) await release.promise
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
