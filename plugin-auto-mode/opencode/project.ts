// Facts about the project, read once at start. A file or remote the agent changes later cannot
// change what the reviewer trusts in this run.
import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { clip, excerpt, MAX_ARGUMENT_CHARS, withoutCredentials, type Evidence } from "./evidence.ts"
import { readShownFile } from "./files.ts"

export type Project = Pick<Evidence, "directory" | "remotes" | "instructions">

const MAX_INSTRUCTION_CHARS = 8_000

export async function describeProject(directory: string): Promise<Project> {
  const [remotes, globalRules, projectRules] = await Promise.all([
    gitRemotes(directory),
    readInstructions(join(homedir(), ".config", "opencode", "AGENTS.md")),
    readInstructions(join(directory, "AGENTS.md")),
  ])
  return { directory, remotes, instructions: [...globalRules, ...projectRules] }
}

async function gitRemotes(directory: string): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)("git", ["remote", "-v"], { cwd: directory })
    const pushRemotes = stdout.split("\n").filter((line) => line.endsWith("(push)"))
    return pushRemotes.map((line) => withoutCredentials(line.replace(/\s*\(push\)$/, "").replace("\t", " ")))
  } catch {
    return [] // Not a git repository.
  }
}

async function readInstructions(path: string): Promise<Evidence["instructions"]> {
  try {
    return [{ source: path, text: await readShownFile(path) }]
  } catch {
    return [] // The file is optional.
  }
}

/** A test name can occur only in the omitted middle. Prefer the longest matching word over a common runner name. */
export function instructionPreview(text: string, resource = ""): string {
  const preview = clip(text, MAX_INSTRUCTION_CHARS)
  if (preview === text || !resource) return preview
  const half = MAX_INSTRUCTION_CHARS / 2
  const middle = text.slice(half, -half)
  const words = new Set(resource.slice(0, MAX_ARGUMENT_CHARS).split(/\s+/))
  for (const word of [...words].sort((a, b) => b.length - a.length)) {
    if (preview.includes(word)) continue
    const index = middle.indexOf(word)
    if (index >= 0) return text.slice(0, half) + excerpt(middle, index, word.length) + text.slice(-half)
  }
  return preview
}
