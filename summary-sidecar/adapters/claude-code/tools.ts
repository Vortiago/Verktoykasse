import { RESULT_CHARS } from "../../jobs/summary/prompt.ts"
import type { ToolUse } from "../../sidecar-core/claude-code/transcript.ts"
import { shorten } from "../../sidecar-core/transcript.js"

/** Only the output of a command that worked can prove a measurement. */
export function readEvidence({ tool, text, isError }: ToolUse) {
  return tool === "Bash" && !isError && text ? shorten(text, RESULT_CHARS) : undefined
}
