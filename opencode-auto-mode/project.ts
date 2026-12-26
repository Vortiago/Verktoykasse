// Facts about the project, read once at start. A file or remote the agent changes later cannot
// change what the reviewer trusts in this run.
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { clip, withoutCredentials, type Evidence } from "./evidence.ts"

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
    return [{ source: path, text: clip(await readFile(path, "utf8"), MAX_INSTRUCTION_CHARS) }]
  } catch {
    return [] // The file is optional.
  }
}
