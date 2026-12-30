// canonical source: sidecar-core/json-files.ts@526f8ef sha256:ef08aa0e92cbc9f67cfdd0cecbe9264ade70bfc80c675af90e2e5d07ff5b18b5 - @generated vendored copy, do not edit here
// Writes the files a sidecar keeps: whole JSON files that a reader never sees half of, and logs with
// one JSON object per line.
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

/** A session ID can hold characters that a file name cannot. */
export function sessionPath(directory: string, sessionID: string, extension: string) {
  return join(directory, sessionID.replace(/[^\w.-]/g, "_") + extension)
}

/** Another program can read the file at any time, and a rename never shows it half a file. */
export function replaceFile(path: string, text: string, mode?: number) {
  // The random part keeps two writers apart.
  const temporary = `${path}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    writeFileSync(temporary, text, { mode })
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/** A full disk must not stop the work that the log describes. */
export function appendJsonLine(path: string, entry: Record<string, unknown>) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    // An entry can quote the conversation or a command, so only the owner can read the log.
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
  } catch (error) {
    console.error(`could not write ${path}`, error)
  }
}
