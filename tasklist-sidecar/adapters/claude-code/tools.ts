import { formatToolCall } from "../../jobs/tasklist/prompt.js"
import type { ToolUse } from "../../sidecar-core/claude-code/transcript.ts"

export function describeTool({ tool, input, text, isError }: ToolUse) {
  const status = text === undefined ? "stopped" : isError ? "error" : "completed"
  return formatToolCall({ name: tool, input, status, output: text })
}
