// Finds and reads the local scripts a shell command runs, so the reviewer judges what runs and not
// only its name. This is best effort: the policy tells the reviewer that an unseen script is unknown.
import { homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { clip, type Script } from "./evidence.ts"
import { readShownFile } from "./files.ts"
import { findPackageManager, packageCall, readPackageCall, type PackageCall } from "./package-calls.ts"

export interface ScriptTargets {
  /** Relative to where the command starts, as is the folder of a package call. */
  files: string[]
  packageCalls: PackageCall[]
}

const MAX_SCRIPTS = 16
const MAX_SCRIPT_CHARS = 8_000

const SHELLS = new Set(["bash", "sh", "zsh", "fish", "source", "."])
const INTERPRETERS = new Set(["python", "python3", "node", "deno", "bun", "tsx", "ts-node", "ruby", "perl", "php", "pwsh"])
const WRAPPERS = new Set([
  ...["env", "sudo", "nohup", "time", "timeout", "nice", "exec", "command", "builtin"],
  ...["npx", "bunx", "uv", "poetry", "run"],
  ...["then", "do", "else", "{", "!"],
])
const FOLDER_OPTION = /^(?:--(?:prefix|dir|cwd|directory)(?:=(.+))?|-C(.+)?)$/
const INLINE_CODE = /^(-c|-e|-p|-m|-pe|--eval|--print)$/
const SHELL_INLINE_CODE = /^-[a-z]*c$/

export function scriptTargets(command: string): ScriptTargets {
  const targets: ScriptTargets = { files: [], packageCalls: [] }
  const outerFolders: string[] = []
  let folder = ""
  for (const words of splitCommands(command)) {
    const [program, ...args] = withoutWrappers(words)
    if (!program) continue
    if (program === "(") outerFolders.push(folder)
    if (program === ")") folder = outerFolders.pop() ?? ""
    if (program === "cd") folder = within(folder, args[0] ?? "~")
    const file = scriptFile(program, args)
    if (file) targets.files.push(within(folder, file))
    if (program === "make") {
      targets.files.push(within(within(folder, takeFolderOption(args).chosen), "Makefile"))
    }
    const manager = findPackageManager(words)
    if (manager) {
      const { chosen, rest } = takeFolderOption(manager.args)
      targets.packageCalls.push(packageCall(manager.program, rest, within(folder, chosen)))
    }
    const inner = scriptTargets(shellCode(program, args))
    targets.files.push(...inner.files.map((path) => within(folder, path)))
    targets.packageCalls.push(...inner.packageCalls.map((call) => ({ ...call, folder: within(folder, call.folder) })))
  }
  return targets
}

export async function readScripts(command: string, directory: string): Promise<Script[]> {
  const found = new Map<string, string>()
  const addFile = async (path: string) => {
    if (!found.has(path)) found.set(path, await contentOf(path))
  }
  const commands = [{ command, folder: directory }]
  // The loop also reaches the commands it adds, because a package script can run another one.
  for (const { command, folder } of commands) {
    if (found.size > MAX_SCRIPTS) break
    const targets = scriptTargets(command)
    for (const call of targets.packageCalls) {
      const { scripts, files } = await readPackageCall({ ...call, folder: absolute(call.folder, folder) })
      for (const { manifest, name, body } of scripts) {
        const path = `${relative(directory, manifest)}#scripts.${name}`
        if (found.has(path)) continue
        found.set(path, clip(body, MAX_SCRIPT_CHARS))
        commands.push({ command: body, folder: dirname(manifest) })
      }
      for (const file of files) await addFile(file)
    }
    for (const file of targets.files) await addFile(absolute(file, folder))
  }
  const shown = [...found].slice(0, MAX_SCRIPTS).map(([path, content]) => ({ path, content }))
  if (found.size <= MAX_SCRIPTS) return shown
  return [...shown, { path: "further scripts", content: "[not shown: the call runs too many scripts]" }]
}

async function contentOf(path: string): Promise<string> {
  try {
    return clip(await readShownFile(path), MAX_SCRIPT_CHARS)
  } catch (error) {
    // The reviewer must know that it judges the call without the script.
    return `[not shown: ${error instanceof Error ? error.message : error}]`
  }
}

function within(folder: string, path: string): string {
  return /^[/~]/.test(path) ? path : join(folder, path)
}

function absolute(path: string, directory: string): string {
  return resolve(directory, path.replace(/^~(?=\/|$)/, homedir()))
}

/** Takes the option that makes a tool run in another folder, such as `--prefix app` or `-C app`. */
function takeFolderOption(args: readonly string[]): { chosen: string; rest: string[] } {
  const index = args.findIndex((arg) => FOLDER_OPTION.test(arg))
  if (index < 0) return { chosen: "", rest: [...args] }
  const [, longValue, shortValue] = FOLDER_OPTION.exec(args[index] ?? "") ?? []
  const attached = longValue ?? shortValue
  return { chosen: attached ?? args[index + 1] ?? "", rest: args.toSpliced(index, attached ? 1 : 2) }
}

/** The command text in `bash -c '...'` or `eval '...'`. */
function shellCode(program: string, args: readonly string[]): string {
  if (program === "eval") return args.join(" ")
  if (!SHELLS.has(program)) return ""
  const option = args.findIndex((arg) => SHELL_INLINE_CODE.test(arg))
  return option < 0 ? "" : (args[option + 1] ?? "")
}

function scriptFile(program: string, args: readonly string[]): string | undefined {
  const isShell = SHELLS.has(program)
  if (!isShell && !INTERPRETERS.has(program)) return program.includes("/") ? program : undefined
  for (const arg of args) {
    if (INLINE_CODE.test(arg) || (isShell && SHELL_INLINE_CODE.test(arg))) return undefined
    if (arg.startsWith("-") || arg === "run") continue
    // `bun install` names no file, and `bun x.ts` does.
    return program !== "bun" || /[./]/.test(arg) ? arg : undefined
  }
  return undefined
}

function withoutWrappers(words: readonly string[]): string[] {
  let start = 0
  while (start < words.length) {
    const word = words[start] ?? ""
    const isDuration = /^\d+[smh]?$/.test(word)
    // A wrapper can have options of its own, such as `sudo -E`.
    if (!WRAPPERS.has(word) && !/^(\w+=|-)/.test(word) && !isDuration) break
    start += 1
  }
  return words.slice(start)
}

/**
 * The words of each simple command. Quotes are removed, and a separator inside quotes does not split.
 * A bracket of a subshell comes back as a command of its own.
 */
function splitCommands(command: string): string[][] {
  const commands: string[][] = [[]]
  for (const token of command.matchAll(/'([^']*)'|"([^"]*)"|([()])|([;&|\n]+)|([^\s'";&|()]+)/g)) {
    if (token[3]) commands.push([token[3]], [])
    else if (token[4]) commands.push([])
    else commands.at(-1)?.push(token[1] ?? token[2] ?? token[5] ?? "")
  }
  return commands.filter((words) => words.length > 0)
}
