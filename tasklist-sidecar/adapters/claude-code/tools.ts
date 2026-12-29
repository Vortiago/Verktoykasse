import type { ToolUse } from "../../sidecar-core/claude-code/transcript.ts"
import { shorten } from "../../sidecar-core/transcript.js"

const MAX_INPUT_CHARS = 200
const MAX_OUTPUT_CHARS = 300

export function describeTool({ tool, input, text, isError }: ToolUse) {
  const call = `${tool} ${shorten(JSON.stringify(input ?? {}), MAX_INPUT_CHARS)}`
  if (text === undefined) return `${call} -> stopped`
  return `${call} -> ${isError ? "error" : "completed"}: ${shorten(text, MAX_OUTPUT_CHARS)}`
}
