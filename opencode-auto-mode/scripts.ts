// Finds and reads the local scripts a shell command runs, so the reviewer judges what runs and not
// only its name. This is best effort: the policy tells the reviewer that an unseen script is unknown.
import { dirname, relative } from "node:path"
import { absolute, commandsIn, programName, SHELL_INLINE_CODE, SHELLS, within } from "./commands.ts"
import { clip, type Script } from "./evidence.ts"
import { readShownFile } from "./files.ts"
import { gitCall, hookFiles, type GitCall } from "./git-hooks.ts"
import { findPackageManager, hasCustomShell, packageCall, readPackageCall, type PackageCall } from "./package-calls.ts"
import type { Route } from "./scope.ts"

export interface ScriptTargets {
  /** Relative to where the command starts, as is the folder of each call. */
  files: string[]
  packageCalls: PackageCall[]
  gitCalls: GitCall[]
}

const MAX_SCRIPTS = 16
const MAX_SCRIPT_CHARS = 8_000

const INTERPRETERS = new Set(["python", "node", "deno", "bun", "tsx", "ts-node", "ruby", "perl", "php", "pwsh"])
const FOLDER_OPTION = /^(?:--(?:prefix|dir|cwd|directory)(?:=(.+))?|-C(.+)?)$/
const NODE_VALUE_OPTIONS = ["-C", "--conditions", "--loader", "--experimental-loader", "--tsconfig", "--config", "--title"]
/** The options whose value is the next word, for the programs that have them. */
const VALUE_OPTIONS: Record<string, string[]> = {
  python: ["-W", "-X"],
  node: NODE_VALUE_OPTIONS,
  tsx: NODE_VALUE_OPTIONS,
  bun: ["-c", "--config", "--cwd"],
  deno: ["-c", "--config", "--import-map"],
  ruby: ["-I", "-C"],
  perl: ["-I"],
  php: ["-d", "-c"],
  pwsh: ["-ExecutionPolicy"],
  bash: ["-o", "-O", "+o", "+O", "--rcfile", "--init-file"],
  sh: ["-o", "+o"],
  zsh: ["-o", "+o"],
}
const LOADS_CODE = /^(-r|--require|--import|--preload|--loader|--experimental-loader)(?:=(.+))?$/
const INLINE_CODE = /^(-c|-e|-p|-m|-pe|--eval|--print)$/

export function scriptTargets(command: string): ScriptTargets {
  const targets: ScriptTargets = { files: [], packageCalls: [], gitCalls: [] }
  for (const { folder, words, program, args } of commandsIn(command)) {
    if (programName(program) === "make") targets.files.push(...makefiles(args, folder))
    else targets.files.push(...scriptFiles(program, args).map((file) => within(folder, file)))
    if (programName(program) === "git") targets.gitCalls.push(gitCall(args, folder))
    const manager = findPackageManager(words)
    if (manager) {
      const { chosen, rest } = takeFolderOption(manager.args)
      targets.packageCalls.push(packageCall(manager.program, rest, within(folder, chosen)))
    }
  }
  return targets
}

/** Make applies every -C before it opens any of the files named by -f. */
function makefiles(args: readonly string[], folder: string): string[] {
  const files: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ""
    if (arg === "--") break
    const match = /^(?:-([Cf])(.*)|--(directory|file|makefile)(?:=(.*))?)$/.exec(arg)
    if (!match) continue
    const value = match[2] || match[4] || args[++index]
    if (!value) continue
    if (match[1] === "C" || match[3] === "directory") folder = within(folder, value)
    else files.push(value)
  }
  return (files.length ? files : ["Makefile"]).map((file) => within(folder, file))
}

export async function hookRoute(command: string, directory: string): Promise<Route> {
  const { packageCalls, gitCalls } = scriptTargets(command)
  for (const call of packageCalls) {
    if (/script[-_]shell/i.test(command) || await hasCustomShell(absolute(call.folder, directory))) return "ask"
  }
  if (packageCalls.some((call) => call.isInstall || call.isPackaging)) return "review"
  for (const call of gitCalls) {
    const files = await hookFiles({ ...call, folder: absolute(call.folder, directory) })
    if (files.length) return "review"
  }
  return "run"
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
    for (const call of targets.gitCalls) {
      for (const file of await hookFiles({ ...call, folder: absolute(call.folder, folder) })) await addFile(file)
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

/** Takes the option that makes a tool run in another folder, such as `--prefix app` or `-C app`. */
function takeFolderOption(args: readonly string[]): { chosen: string; rest: string[] } {
  const index = args.findIndex((arg) => FOLDER_OPTION.test(arg))
  if (index < 0) return { chosen: "", rest: [...args] }
  const [, longValue, shortValue] = FOLDER_OPTION.exec(args[index] ?? "") ?? []
  const attached = longValue ?? shortValue
  return { chosen: attached ?? args[index + 1] ?? "", rest: args.toSpliced(index, attached ? 1 : 2) }
}

/** The script a program runs, after any file that an option loads before it. */
function scriptFiles(executable: string, args: readonly string[]): string[] {
  const program = programName(executable)
  const isShell = SHELLS.has(program)
  if (!isShell && !INTERPRETERS.has(program)) return /[\\/]/.test(executable) ? [executable] : []
  const files: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    const [option, , attached] = LOADS_CODE.exec(arg) ?? []
    if (option) {
      const loaded = attached ?? args[(index += 1)] ?? ""
      // A name without a dot or a slash is an installed package.
      if (/[./]/.test(loaded)) files.push(loaded)
      continue
    }
    if (VALUE_OPTIONS[program]?.includes(arg)) {
      index += 1
      continue
    }
    if (INLINE_CODE.test(arg) || (isShell && SHELL_INLINE_CODE.test(arg))) return files
    if (arg.startsWith("-") || arg === "run") continue
    // `bun install` names no file, and `bun x.ts` does.
    return program !== "bun" || /[./]/.test(arg) ? [...files, arg] : files
  }
  return files
}
