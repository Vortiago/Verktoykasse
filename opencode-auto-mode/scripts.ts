// Finds and reads the local scripts a shell command runs, so the reviewer judges what runs and not
// only its name. This is best effort: the policy tells the reviewer that an unseen script is unknown.
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { clip, type Script } from "./evidence.ts"
import { readShownFile } from "./files.ts"

export interface ScriptTargets {
  files: string[]
  /** `folder` holds the package.json, relative to where the command starts. */
  packageScripts: { name: string; folder: string }[]
}

const MAX_SCRIPTS = 8
const MAX_SCRIPT_CHARS = 8_000

const SHELLS = new Set(["bash", "sh", "zsh", "fish", "source", "."])
const INTERPRETERS = new Set(["python", "python3", "node", "deno", "bun", "tsx", "ts-node", "ruby", "perl", "php", "pwsh"])
const WRAPPERS = new Set(["env", "sudo", "nohup", "time", "exec", "npx", "bunx", "uv", "poetry", "run", "timeout"])
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"])
const FOLDER_OPTION = /^(?:--(?:prefix|dir|cwd|directory)(?:=(.+))?|-C(.+)?)$/
const INLINE_CODE = /^(-c|-e|-p|-m|-pe|--eval|--print)$/
const SHELL_INLINE_CODE = /^-[a-z]*c$/

export function scriptTargets(command: string): ScriptTargets {
  const targets: ScriptTargets = { files: [], packageScripts: [] }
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
    if (program !== "make" && !PACKAGE_MANAGERS.has(program)) continue

    const { chosen, rest } = takeFolderOption(args)
    const runsIn = within(folder, chosen)
    if (program === "make") targets.files.push(within(runsIn, "Makefile"))
    const name = program === "make" ? undefined : packageScript(rest)
    if (name) targets.packageScripts.push({ name, folder: runsIn })
  }
  return targets
}

export async function readScripts(command: string, directory: string): Promise<Script[]> {
  const scripts: Script[] = []
  const targets = scriptTargets(command)
  for (const { name, folder } of targets.packageScripts) {
    const manifest = within(folder, "package.json")
    const bodies = await packageScripts(absolute(manifest, directory))
    for (const entry of [`pre${name}`, name, `post${name}`]) {
      const body = bodies[entry]
      if (typeof body !== "string") continue
      scripts.push({ path: `${manifest}#scripts.${entry}`, content: clip(body, MAX_SCRIPT_CHARS) })
      targets.files.push(...scriptTargets(body).files.map((file) => within(folder, file)))
    }
  }
  for (const file of new Set(targets.files)) scripts.push(await readScript(absolute(file, directory)))
  return scripts.slice(0, MAX_SCRIPTS)
}

async function readScript(path: string): Promise<Script> {
  try {
    return { path, content: clip(await readShownFile(path), MAX_SCRIPT_CHARS) }
  } catch (error) {
    // The reviewer must know that it judges the call without the script.
    return { path, content: `[not shown: ${error instanceof Error ? error.message : error}]` }
  }
}

async function packageScripts(manifest: string): Promise<Record<string, unknown>> {
  try {
    const { scripts } = JSON.parse(await readShownFile(manifest)) as { scripts?: Record<string, unknown> }
    return scripts ?? {}
  } catch {
    return {} // No manifest here. The package manager reports that itself.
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

function scriptFile(program: string, args: readonly string[]): string | undefined {
  const isShell = SHELLS.has(program)
  if (!isShell && !INTERPRETERS.has(program)) return program.includes("/") ? program : undefined
  for (const arg of args) {
    if (INLINE_CODE.test(arg) || (isShell && SHELL_INLINE_CODE.test(arg))) return undefined
    if (!arg.startsWith("-") && arg !== "run") return arg
  }
  return undefined
}

function packageScript(args: readonly string[]): string | undefined {
  const [verb, name] = args.filter((arg) => !arg.startsWith("-"))
  if (verb === "run" || verb === "run-script") return name
  return verb === "test" || verb === "start" ? verb : undefined
}

function withoutWrappers(words: readonly string[]): string[] {
  let start = 0
  while (start < words.length) {
    const word = words[start] ?? ""
    const isDuration = /^\d+[smh]?$/.test(word)
    if (!WRAPPERS.has(word) && !/^\w+=/.test(word) && !isDuration) break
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
