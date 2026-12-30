// Finds files that a Git command prints, commits or may push, even when the command omits their names.
import { execFile } from "node:child_process"
import { join, normalize, sep } from "node:path"
import { parseArgs, promisify } from "node:util"
import { absolute, commandsIn, programName } from "./commands.ts"
import { MAX_ACTION_CHARS, type PriorInput } from "./evidence.ts"
import { gitCall } from "./git-hooks.ts"
import { hidesAnotherCommand } from "./read-only.ts"
import { isSecretPath } from "./secrets.ts"

const PRINTS_PATCH = /^(-p|-u|--patch|-U\d+)$/
// This module runs git with these, so an option that can write a file or start a program is left out.
const PASSED_OPTION = /^(--cached|--staged|--merge-base|--|-\d+)$/

/** A redacted git add can hide a secret from the push review. Keep only the warning. */
export function mayPushSecret(
  { command, workdir, directory }: { command: string; workdir?: string | null; directory: string },
  recent: readonly PriorInput[],
) {
  if (!command.includes("push")) return
  const pushes = gitSteps({ command, workdir: workdir ?? "." }, directory).filter(({ verb }) => verb === "push")
  const pushFolders = new Set(pushes.map(({ folder }) => folder))
  if (!pushFolders.size) return
  const staged = new Map<string, Map<string, boolean>>()
  const renamed = new Set<string>()
  for (const { tool, input, failed } of recent) {
    if (tool !== "shell") continue
    for (const { folder, verb, args, direct } of gitSteps(input, directory)) {
      if (workdir !== null && !pushFolders.has(folder)) continue
      if (failed && direct) {
        // Git can stage one path and still exit 1 because another path is ignored.
        if (verb !== "add" || args.filter((arg) => !arg.startsWith("-")).length === 1) continue
      }
      let paths = staged.get(folder)
      if (verb === "add") {
        for (const path of args.filter(isSecretPath)) {
          paths ??= new Map()
          paths.set(normalize(path), true)
        }
        if (paths) staged.set(folder, paths)
      }
      if (!paths) continue
      if (verb === "mv") renamed.add(folder)
      if (verb === "commit") {
        const selected = direct && !renamed.has(folder) ? commitPaths(args) : undefined
        if (selected?.length) {
          if (selectsSecret(selected, folder, paths.keys())) return true
          continue
        }
        if (!selected && canRestage(verb, args)) return true
        for (const isStaged of paths.values()) if (isStaged) return true
        continue
      }
      if (canRestage(verb, args)) {
        for (const path of paths.keys()) paths.set(path, true)
        continue
      }
      const adding = verb === "add"
      if (!direct && !adding) continue
      const selected = adding ? args : unstagedPaths(verb, args)
      if (!selected.length) continue
      const targets = selected.map((path) => absolute(path, folder))
      for (const [path, isStaged] of paths) {
        if (isStaged === adding) continue
        const file = absolute(path, folder)
        if (targets.some((target) => covers(target, file))) paths.set(path, adding)
      }
    }
  }
}

// Naming paths implies --only. Options such as --include can commit the rest of the index too.
function commitPaths(args: readonly string[]) {
  try {
    return parseArgs({
      args, allowPositionals: true,
      options: {
        only: { type: "boolean", short: "o" },
        message: { type: "string", short: "m" },
        file: { type: "string", short: "F" },
        quiet: { type: "boolean", short: "q" },
        "no-verify": { type: "boolean", short: "n" },
      },
    }).positionals
  } catch {
    return undefined // An unknown option can change which paths Git commits.
  }
}

function selectsSecret(selected: string[], folder: string, secrets: Iterable<string>) {
  if (selected.some(isSecretPath)) return true
  const names = [...secrets]
  const isPattern = (path: string) => /^:|[*?[\]]/.test(path) || (sep !== "\\" && path.includes("\\"))
  if (names.some(isPattern) || selected.some(isPattern)) return true
  const files = names.map((name) => absolute(name, folder).toLowerCase())
  return selected.some((path) => {
    const target = absolute(path, folder).toLowerCase()
    return files.some((file) => covers(target, file))
  })
}

function covers(target: string, file: string) {
  return file === target || file.startsWith(target.endsWith(sep) ? target : target + sep)
}

// Unstaging leaves the working copy in place. A later commit can include it again.
function canRestage(verb: string, args: readonly string[]) {
  if (verb === "add") return args.some((arg) => /^(?:\.|--all|--update|-\w*[Au]\w*)$/.test(arg))
  if (verb === "commit") return args.some((arg) => /^(?:\.|--all|-\w*a\w*)$/.test(arg) || isSecretPath(arg))
  return verb === "stash" && args.includes("--index")
}

// A patch, another source or an exclusion can leave changes staged.
function unstagedPaths(verb: string, [option, ...paths]: readonly string[]) {
  const restore = verb === "restore" && (option === "--staged" || option === "-S")
  const reset = verb === "reset" && (option === "HEAD" || option === "--")
  const remove = verb === "rm" && option === "--cached"
  if (!restore && !reset && !remove) return []
  if (paths.some((path) => path !== "--" && /^[-:]/.test(path))) return []
  return paths.filter((path) => path !== "--")
}

function gitSteps(input: unknown, directory: string) {
  const { command, workdir = "." } = (input ?? {}) as { command?: unknown; workdir?: unknown }
  if (typeof command !== "string" || command.length > MAX_ACTION_CHARS || typeof workdir !== "string") return []
  const calls = commandsIn(command, absolute(workdir, directory))
  return calls
    .filter(({ program }) => programName(program) === "git")
    .map(({ folder, program, words, args }) => {
      const direct = calls.length === 1 && words[0] === program &&
        !hidesAnotherCommand(command) && !/[#<>]/.test(command) && !command.includes("--git-dir")
      return { ...gitCall(args, folder), direct }
    })
}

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
