import type { SessionMessageInfo } from "@opencode/client"
import type { Message } from "../../sidecar-core/sidecar.js"
import { shorten } from "../../sidecar-core/transcript.js"
import { pullRequestURLs } from "../../jobs/pullrequests.ts"

interface EvidenceScope {
  since?: number
  pending?: ReadonlySet<string>
  seen?: ReadonlySet<string>
}

export function creationEvidence(infos: readonly SessionMessageInfo[], { since, pending, seen }: EvidenceScope = {}): Message[] {
  const included = (id: string, completedAt?: number) =>
    !seen?.has(id) && (since === undefined || pending?.has(id) || (completedAt ?? 0) >= since)
  return infos.flatMap(info => {
    if (info.type === "shell") {
      return info.status === "exited" && info.exit === 0 && info.output && included(info.id, info.time.completed)
        ? evidence(info.id, "shell", { command: info.command }, info.output.output)
        : []
    }
    if (info.type !== "assistant") return []
    return info.content.flatMap((part): Message[] => {
      if (part.type !== "tool" || part.state.status !== "completed") return []
      const id = `${info.id}:${part.id}`
      if (!included(id, part.time.completed)) return []
      const { input, content, metadata } = part.state
      if (typeof metadata?.exit === "number" && metadata.exit !== 0) return []
      const output = content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n")
      return evidence(id, part.name, input, output)
    })
  })
}

function evidence(id: string, tool: string, input: object, output: string): Message[] {
  const urls = pullRequestURLs(output)
  if (!urls.length) return []
  return [{
    id,
    role: "tool",
    text: JSON.stringify({
      tool,
      input: shorten(JSON.stringify(input), 2_000),
      output: shorten(output, 4_000),
      urls: urls.slice(0, 50),
    }),
    isComplete: true,
  }]
}
