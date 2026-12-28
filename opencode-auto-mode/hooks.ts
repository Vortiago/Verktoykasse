// Checks which calls must reach review despite an allow rule. Only the reviewer requests file contents.
import { lstat, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { absolute, commandsIn, programName } from "./commands.ts"
import { gitCall, hookFiles } from "./git-hooks.ts"
import type { Route } from "./scope.ts"

const PACKAGE_MANAGER = /(?:^|[\\/])(npm|pnpm|yarn|bun)(?:\.(?:cmd|bat|exe|ps1|com)|@.*)?$/i
const FOLDER_OPTION = /^(?:--(?:prefix|dir|cwd|directory)(?:=(.+))?|-C(.+)?)$/
const INSTALL = /^(i|in|ic|it|sit|ci|cit|(ins|isn|clean-i|install-)[\w-]*|add|a)$/
const UPDATE = /^(u|up|update|upgrade|udpate|rebuild|rb|link|ln|dedupe|ddp)$/
const REMOVAL = /^(uninstall|un|unlink|remove|rm|r|prune)$/
const SCRIPT_SHELL = /^\s*["']?script[-_]shell["']?\s*=/im

export async function checkHooks(command: string, directory: string, workdir = ".") {
  const files = new Set<string>()
  const start = absolute(workdir, directory)
  let route: Route = "run"
  for (const { folder, program, args, words } of commandsIn(command)) {
    const cwd = absolute(folder, start)
    if (programName(program) === "git") {
      for (const path of await hookFiles(gitCall(args, cwd))) files.add(relativePath(directory, path))
    }
    const task = packageTask(words)
    if (!task) continue
    if (/script[-_]shell/i.test(command) || await hasCustomShell(absolute(task.path, cwd))) return { route: "ask", files: [] }
    if (task.needsReview) route = "review"
  }
  return { route: files.size ? "review" : route, files: [...files] }
}

/** Names only. The reviewer must request each manifest through read_file. */
export function installManifests(command: string, directory: string, workdir: string | null = ".") {
  if (!/npm/i.test(command)) return
  const paths = new Set<string>()
  for (const { folder, program, words } of commandsIn(command, absolute(workdir ?? ".", directory))) {
    if (["echo", "printf"].includes(programName(program))) continue
    const task = packageTask(words)
    if (!task?.runsInstallHooks) continue
    if (workdir === null) return null
    const path = join(absolute(task.path, folder), "package.json")
    paths.add(relativePath(directory, path))
  }
  if (paths.size) return [...paths]
}

function relativePath(directory: string, path: string) {
  return relative(directory, path).split(sep).join("/")
}

function packageTask(words: string[]) {
  const index = words.findIndex((word) => PACKAGE_MANAGER.test(word))
  if (index < 0) return
  const manager = PACKAGE_MANAGER.exec(words[index])?.[1]?.toLowerCase()
  const args = words.slice(index + 1)
  const option = args.findIndex((arg) => FOLDER_OPTION.test(arg))
  let path = "."
  if (option >= 0) {
    const [, long, short] = FOLDER_OPTION.exec(args[option]) ?? []
    path = long ?? short ?? args[option + 1] ?? "."
    args.splice(option, long || short ? 1 : 2)
  }
  const verbs = args.filter((word) => !word.startsWith("-"))
  const implicitInstall = manager === "yarn" && !verbs.length
  const changesPackages = verbs.some((word) => INSTALL.test(word) || UPDATE.test(word) || (manager === "npm" && REMOVAL.test(word)))
  const runsScript = verbs[0] === "run" || verbs[0] === "run-script"
  const packages = !runsScript && (verbs.includes("pack") || verbs.includes("publish"))
  const runsInstallHooks = manager === "npm" && isInstallCommand(args) && !ignoresScripts(args)
  return { path, needsReview: implicitInstall || changesPackages || packages, runsInstallHooks }
}

/** An option can take a value before the command, as in npm --loglevel error install. */
function isInstallCommand(args: string[]) {
  for (const [index, word] of args.entries()) {
    if (word.startsWith("-")) continue
    if (INSTALL.test(word)) return true
    if (!args[index - 1]?.startsWith("-")) return false
  }
  return false
}

function ignoresScripts(args: string[]) {
  const end = args.findIndex((word) => word === "--" || word.startsWith("#"))
  const options = end < 0 ? args : args.slice(0, end)
  const flags = options.filter((arg) => /^--(?:no-)?ignore-scripts(?:=|$)/.test(arg))
  if (flags.length !== 1) return false
  return flags[0] === "--ignore-scripts=true" ||
    (flags[0] === "--ignore-scripts" && options[options.indexOf(flags[0]) + 1] !== "false")
}

export async function hasCustomShell(folder: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.npm_config_script_shell || env.NPM_CONFIG_SCRIPT_SHELL) return true
  const home = env.HOME || env.USERPROFILE || homedir()
  const bin = dirname(env.npm_node_execpath || process.execPath)
  const prefix = env.npm_config_prefix || env.NPM_CONFIG_PREFIX || env.PREFIX || (process.platform === "win32" ? bin : dirname(bin))
  const paths = new Set([
    env.npm_config_userconfig || env.NPM_CONFIG_USERCONFIG || join(home, ".npmrc"),
    env.npm_config_globalconfig || env.NPM_CONFIG_GLOBALCONFIG || join(prefix, "etc", "npmrc"),
  ])
  if (process.platform !== "win32") paths.add("/etc/npmrc")
  for (let parent = folder; ; parent = dirname(parent)) {
    paths.add(join(parent, ".npmrc"))
    if (parent === dirname(parent)) break
  }
  for (const path of paths) if (await setsShell(resolve(folder, path))) return true
  return false
}

/** Only the presence of a shell setting leaves this function. An npmrc can contain credentials. */
async function setsShell(path: string): Promise<boolean> {
  try {
    const file = await lstat(path)
    if (!file.isFile() || file.size > 1_000_000) return true
    return SCRIPT_SHELL.test(await readFile(path, "utf8"))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"
  }
}
