import type { SessionMessageInfo } from "@opencode/client"
import type { Message } from "../../sidecar-core/sidecar.js"
import { shorten } from "../../sidecar-core/transcript.js"
import { pullRequestURLs } from "../../jobs/pullrequests.ts"

export function creationEvidence(infos: readonly SessionMessageInfo[]): Message[] {
  return infos.flatMap(info => {
    if (info.type !== "assistant") return []
    return info.content.flatMap((part, index): Message[] => {
      if (part.type !== "tool" || part.state.status !== "completed") return []
      const { input, content, metadata } = part.state
      if (typeof metadata?.exit === "number" && metadata.exit !== 0) return []
      const output = content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n")
      const urls = pullRequestURLs(output)
      if (!urls.length) return []
      return [{
        id: `${info.id}:${index}`,
        role: "tool",
        text: JSON.stringify({
          tool: part.name,
          input: shorten(JSON.stringify(input), 2_000),
          output: shorten(output, 4_000),
          urls: urls.slice(0, 50),
        }),
        isComplete: true,
      }]
    })
  })
}
