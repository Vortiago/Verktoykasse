// Finds and reads the local scripts a shell command runs, so the reviewer judges what runs and not
// only its name. This is best effort: the policy tells the reviewer that an unseen script is unknown.
import { readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { clip, type Script } from "./evidence.ts"
import { isSecretPath } from "./secrets.ts"

export interface ScriptTargets {
  files: string[]
  packageScripts: string[]
  make: boolean
}

const MAX_SCRIPTS = 8
const MAX_SCRIPT_CHARS = 8_000
const MAX_SCRIPT_BYTES = 1_000_000

const SHELLS = new Set(["bash", "sh", "zsh", "fish", "source", "."])
const INTERPRETERS = new Set(["python", "python3", "node", "deno", "bun", "tsx", "ts-node", "ruby", "perl", "php", "pwsh"])
const WRAPPERS = new Set(["env", "sudo", "nohup", "time", "exec", "npx", "bunx", "uv", "poetry", "run", "timeout"])
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"])
const INLINE_CODE = /^(-c|-e|-p|-m|-pe|--eval|--print)$/
const SHELL_INLINE_CODE = /^-[a-z]*c$/

export function scriptTargets(command: string): ScriptTargets {
  const targets: ScriptTargets = { files: [], packageScripts: [], make: false }
  let folder = ""
  for (const words of splitCommands(command)) {
    const [program, ...args] = withoutWrappers(words)
    if (!program) continue
    if (program === "cd") {
      folder = join(folder, args[0] ?? "")
      continue
    }
    const file = scriptFile(program, args)
    if (file) targets.files.push(folder && !/^[/~]/.test(file) ? join(folder, file) : file)
    if (program === "make") targets.make = true
    const script = PACKAGE_MANAGERS.has(program) ? packageScript(args) : undefined
    if (script) targets.packageScripts.push(script)
  }
  return targets
}

export async function readScripts(command: string, directory: string): Promise<Script[]> {
  const scripts: Script[] = []
  const targets = scriptTargets(command)
  const bodies = targets.packageScripts.length > 0 ? await packageScripts(directory) : {}
  for (const name of targets.packageScripts) {
    for (const entry of [`pre${name}`, name, `post${name}`]) {
      const body = bodies[entry]
      if (typeof body !== "string") continue
      scripts.push({ path: `package.json#scripts.${entry}`, content: clip(body, MAX_SCRIPT_CHARS) })
      targets.files.push(...scriptTargets(body).files)
    }
  }
  if (targets.make) targets.files.push("Makefile")
  for (const file of new Set(targets.files)) scripts.push(await readScript(file, directory))
  return scripts.slice(0, MAX_SCRIPTS)
}

async function readScript(file: string, directory: string): Promise<Script> {
  const path = resolve(directory, file.replace(/^~(?=\/)/, homedir()))
  if (isSecretPath(path)) return { path, content: "[not shown: the name marks it as a secret]" }
  try {
    const { size } = await stat(path)
    if (size > MAX_SCRIPT_BYTES) return { path, content: `[not shown: ${size} bytes is too large]` }
    return { path, content: clip(await readFile(path, "utf8"), MAX_SCRIPT_CHARS) }
  } catch {
    // The reviewer must know that it judges the call without the script.
    return { path, content: "[not shown: the file could not be read]" }
  }
}

async function packageScripts(directory: string): Promise<Record<string, unknown>> {
  try {
    const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>
    }
    return manifest.scripts ?? {}
  } catch {
    return {} // No manifest here. The package manager reports that itself.
  }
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

/** The words of each simple command. Quotes are removed, and a separator inside quotes does not split. */
function splitCommands(command: string): string[][] {
  const commands: string[][] = [[]]
  for (const token of command.matchAll(/'([^']*)'|"([^"]*)"|([;&|\n]+)|([^\s'";&|]+)/g)) {
    if (token[3]) commands.push([])
    else commands.at(-1)?.push(token[1] ?? token[2] ?? token[4] ?? "")
  }
  return commands.filter((words) => words.length > 0)
}
