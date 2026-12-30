import type { SessionMessageInfo } from "@opencode/client"
import { resultLinks } from "../../scripts/links.ts"
import type { CallTime } from "../../scripts/monitor.ts"

export interface LinkedResult {
  id: string
  urls: string[]
  time: CallTime
}

/** The finished tool calls and shell commands that name a pull request. */
export function linkedResults(infos: readonly SessionMessageInfo[]): LinkedResult[] {
  return infos.flatMap(info => {
    if (info.type === "shell") return linked(info.id, info.output?.output, info.time.created, info.time.completed)
    if (info.type !== "assistant") return []
    return info.content.flatMap(part => {
      if (part.type !== "tool" || part.state.status !== "completed") return []
      const output = part.state.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n")
      return linked(`${info.id}:${part.id}`, output, part.time.ran ?? part.time.created, part.time.completed)
    })
  })
}

function linked(id: string, output: string | undefined, startedAt: number, returnedAt: number | undefined): LinkedResult[] {
  const urls = output && returnedAt !== undefined ? resultLinks(output) : []
  return urls.length ? [{ id, urls, time: { startedAt, returnedAt: returnedAt! } }] : []
}
