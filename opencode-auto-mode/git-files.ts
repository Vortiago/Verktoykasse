// Finds the files whose content a git command prints or commits. Their names are not in the command.
import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"

const PRINTS_PATCH = /^(-p|-u|--patch|-U\d+)$/
// This module runs git with these, so an option that can write a file or start a program is left out.
const PASSED_OPTION = /^(--cached|--staged|--merge-base|--|-\d+)$/

/** Rejects when git cannot tell, for example for an option value that is not a revision. */
export async function filesInPatch(args: readonly string[], folder: string): Promise<string[]> {
  const [verb = "", ...rest] = args[0] === "--no-pager" ? args.slice(1) : args
  const selection = rest.filter((arg) => PASSED_OPTION.test(arg) || !arg.startsWith("-"))
  if (verb === "commit") return committableFiles(folder)
  if (verb === "diff") return changedFiles(["diff", ...selection], folder)
  const printsPatch = verb === "show" || (verb === "log" && rest.some((arg) => PRINTS_PATCH.test(arg)))
  // `HEAD:file` names its file, so the command shows it already.
  if (!printsPatch || selection.some((arg) => arg.includes(":"))) return []
  return changedFiles([verb, "--format=", ...selection], folder)
}

/** Each changed file, because `-a` or a path adds to what is staged. */
async function committableFiles(folder: string): Promise<string[]> {
  const staged = await changedFiles(["diff", "--cached"], folder)
  const unstaged = await changedFiles(["diff"], folder)
  return [...staged, ...unstaged]
}

async function changedFiles([verb = "", ...args]: readonly string[], folder: string): Promise<string[]> {
  const [root = ""] = await gitLines(["rev-parse", "--show-toplevel"], folder)
  const names = await gitLines([verb, "--name-only", "--no-ext-diff", "--no-textconv", ...args], folder)
  return names.map((name) => join(root, name))
}

async function gitLines(args: readonly string[], folder: string): Promise<string[]> {
  const options = { cwd: folder, maxBuffer: 16_000_000 }
  const safe = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false"]
  const { stdout } = await promisify(execFile)("git", [...safe, ...args], options)
  return stdout.split("\n").filter(Boolean)
}
