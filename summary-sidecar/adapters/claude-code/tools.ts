import type { ToolUse } from "../../sidecar-core/claude-code/transcript.ts"
import { shorten } from "../../sidecar-core/transcript.js"

const RESULT_CHARS = 1_500

/** Only the output of a command that worked can prove a measurement. */
export function readEvidence({ tool, text, isError }: ToolUse) {
  return tool === "Bash" && !isError && text ? shorten(text, RESULT_CHARS) : undefined
}
