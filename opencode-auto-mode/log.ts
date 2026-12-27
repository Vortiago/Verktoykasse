// Appends one JSON line per review to ~/.opencode/auto-mode/log.jsonl.
import { appendFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const LOG_FILE = join(homedir(), ".opencode", "auto-mode", "log.jsonl")

export async function appendLog(entry: Record<string, unknown>, file = LOG_FILE): Promise<void> {
  try {
    await mkdir(dirname(file), { recursive: true })
    // Commands can hold private data, so only the owner can read the log.
    await appendFile(file, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
  } catch (error) {
    console.error(`auto-mode: could not write ${file}: ${error}`)
  }
}
