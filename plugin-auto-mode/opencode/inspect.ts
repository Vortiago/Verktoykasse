// Full chooses the files, directories and earlier session results to inspect.
import { execFile } from "node:child_process"
import { lstat, opendir, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path"
import { promisify } from "node:util"
import { absolute, commandsIn } from "./commands.ts"
import {
  clip, excerpt, MAX_ACTION_CHARS, MAX_USER_MESSAGE_CHARS, previewInputs, priorInputs, toolPart,
  type Inspect, type Message, type PriorInput, type UserMessage,
} from "./evidence.ts"
import {
  checkFile, checkText, externalFolderAllowed, pathProblem, permitted, projectFileProblem, requestedPath, TEMPORARY_ROOT,
  type FileContext,
} from "./file-access.ts"
import { fileFailure, FileUnavailable, readShownFile } from "./files.ts"
import { mayPushSecret } from "./git-files.ts"
import type { ToolSource } from "./host.ts"
import { hidesAnotherCommand } from "./read-only.ts"
import { ruleFor, type Rule } from "./rules.ts"
import { isSecretPath, PRIVATE_TEXT } from "./secrets.ts"
import { inspectTemporary, temporaryScriptFor } from "./temporary-files.ts"

interface Context extends FileContext {
  messages: readonly Message[]
  userMessages: readonly UserMessage[]
  source?: ToolSource
  /** The permission alone can restrict a call, including one inside Code Mode. */
  shell?: string
}

const MAX_CHARS = 8_000
const MAX_ENTRIES = 60
const MAX_RECENT = 50
const MAX_MATCHES = 3
const MAX_RESULT_CHARS = 64_000
const MAX_SEARCH_CHARS = 256_000

export function inspector(context: Context) {
  const calls = priorInputs(context.messages, context.source)
  const { recentToolCalls, originalInput } = sharedInputs(calls, context)
  const script = temporaryScriptFor(context)
  const temporaryScript = script?.blocked ? undefined : script?.path
  const inspect: Inspect = async (request) => {
    if (request.tool === "get_evidence") {
      if ("inputRef" in request) return originalInput(request.inputRef)
      return sessionMatches(context.userMessages, priorResults(context), request.query)
    }
    try {
      if (request.path.startsWith(TEMPORARY_ROOT)) return await inspectTemporary(request, context, script)
      const { root, path } = await projectLocation(request.path, context)
      const hooks = request.tool === "read_file" ? context.hooks : undefined
      const blocked = projectFileProblem(path, root, context.rules, hooks)
      if (blocked) throw new FileUnavailable(blocked)
      const target = join(root, path)
      if (await realpath(target) !== target) throw new FileUnavailable("link-or-alias")
      if (request.tool === "list_files") return await listing(target, path, root, context.rules)
      checkFile(await lstat(target))
      return filePassage(path, await readShownFile(target), request.query)
    } catch (error) {
      throw fileFailure(error)
    }
  }
  return { recentToolCalls, temporaryScript, ...shellEvidence(context, calls), inspect }
}

export function filePassage(path: string, text: string, query?: string) {
  checkText(path, text)
  if (!query || text.length <= MAX_CHARS) return clip(text, MAX_CHARS)
  const index = text.indexOf(query)
  return index < 0 ? "[no match]" : excerpt(text, index, query.length)
}

export function shellEvidence({ shell, directory, workdir }: Pick<Context, "shell" | "directory" | "workdir">, calls: readonly PriorInput[]) {
  if (!shell) return {}
  return { possibleSecretPush: mayPushSecret({ command: shell, workdir, directory }, calls) }
}

async function projectLocation(request: string, context: FileContext) {
  const directory = await realpath(context.directory)
  const selected = requestedPath(request, { ...context, directory })
  const folder = selected.root
  if (folder === directory) return selected
  if (!externalFolderAllowed(folder, context.rules)) throw new FileUnavailable("permission")
  const drive = parse(folder).root
  const blocked = pathProblem(folder.slice(drive.length).split(sep).join("/"), drive, context.rules)
  if (blocked) throw new FileUnavailable(blocked)
  // The session's repository must confirm the checkout. An unrelated workdir cannot extend the project.
  const { stdout } = await promisify(execFile)("git", ["worktree", "list", "--porcelain", "-z"], { cwd: directory })
  const root = registeredCheckout(stdout, folder)
  if (root === folder) return selected
  const prefix = relative(root, folder).split(sep).join("/")
  // Keep parent components visible to the permission checks.
  return { root, path: selected.path === "." ? prefix : `${prefix}/${selected.path}` }
}

function registeredCheckout(worktrees: string, folder: string) {
  // A stale registration must not inherit access from a containing worktree.
  const active = new Map<string, boolean>()
  for (const entry of worktrees.split("\0\0")) {
    const [name, head = ""] = entry.split("\0", 2)
    if (!name.startsWith("worktree ")) continue
    const root = name.slice("worktree ".length).split("/").join(sep)
    active.set(root, head.startsWith("HEAD ") && !entry.includes("\0prunable"))
  }
  let root = folder
  while (!active.has(root) && root !== dirname(root)) root = dirname(root)
  if (!active.get(root)) throw new FileUnavailable("outside-project")
  return root
}

export function sharedInputs(calls: readonly PriorInput[], { directory, rules }: Pick<Context, "directory" | "rules">) {
  const edits = new Map<string, boolean>()
  function mayEdit(path: string): boolean {
    if (!rules) return false
    const cached = edits.get(path)
    if (cached !== undefined) return cached
    const allowed = permittedEdit(path, directory, rules)
    edits.set(path, allowed)
    return allowed
  }
  return previewInputs(calls.map(({ tool, input }) => {
    const withheld = { tool, input: "[not shown: restricted input]" }
    if (!rules || !isFlatInput(input)) return withheld
    const json = JSON.stringify(input)
    if (json.length > MAX_ACTION_CHARS) return withheld
    const allowed = tool === "shell" ? canShareShellInput(input, directory, rules) : canShareEdit(tool, input, mayEdit)
    return allowed ? { tool, input: json } : withheld
  }))
}

function isFlatInput(input: unknown): input is Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false
  for (const [key, value] of Object.entries(input)) {
    if (!["string", "boolean", "number", "undefined"].includes(typeof value)) return false
    if (typeof value === "string" && value.length > MAX_ACTION_CHARS) return false
    if (PRIVATE_TEXT.test(`${key}=${value}`)) return false
  }
  return true
}

function canShareEdit(tool: string, { path, patchText }: Record<string, unknown>, mayEdit: (path: string) => boolean): boolean {
  if (tool === "edit" || tool === "write") return typeof path === "string" && mayEdit(path)
  if (tool !== "patch" || typeof patchText !== "string") return false
  const paths = patchText.split("\n").flatMap((line) => {
    const header = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line.trim())
    return header ? [header[1].trim()] : []
  })
  return paths.length > 0 && paths.length <= MAX_ENTRIES && paths.every(mayEdit)
}

/** The agent supplied this text. Checking its targets never opens a file or grants read_file access. */
function permittedEdit(path: string, directory: string, rules: readonly Rule[]): boolean {
  if (!path || path.startsWith("~") || path.split(/[\\/]/).includes("..")) return false
  const target = absolute(path, directory)
  if (isSecretPath(target)) return false
  const local = relative(directory, target).split(sep).join("/")
  const actions = ["read", "glob", "edit"]
  if (local !== ".." && !local.startsWith("../") && !isAbsolute(local)) return permitted(local, directory, rules, actions)
  if (ruleFor("external_directory", join(dirname(target), "*"), rules)?.effect !== "allow") return false
  return actions.every((action) => ruleFor(action, target, rules)?.effect === "allow")
}

async function listing(target: string, path: string, root: string, rules: Context["rules"]): Promise<string> {
  const names: string[] = []
  let scanned = 0
  for await (const entry of await opendir(target)) {
    if (++scanned > MAX_ENTRIES) {
      names.push("[more entries omitted]")
      break
    }
    const child = path === "." ? entry.name : `${path}/${entry.name}`
    if (projectFileProblem(child, root, rules) || entry.isSymbolicLink()) continue
    if (entry.isDirectory()) names.push(`${entry.name}/`)
    if (!entry.isFile()) continue
    const file = await lstat(join(target, entry.name)).catch((error) => {
      if (error.code === "ENOENT") throw new FileUnavailable("changed")
      throw error
    })
    if (file.nlink === 1) names.push(entry.name)
  }
  return clip(names.join("\n"), MAX_CHARS)
}

function priorResults({ messages, source, rules, directory }: Context): string[] {
  if (!rules) return []
  const parts = messages.slice(-MAX_RECENT)
    .filter((message) => message.type === "assistant")
    .flatMap((message) => message.content?.slice(-MAX_RECENT) ?? [])
  const call = toolPart(messages, source)
  const current = call ? parts.indexOf(call) : -1
  if (source && current < 0) return []
  const results: string[] = []
  for (const part of parts.slice(0, current < 0 ? parts.length : current).slice(-MAX_RECENT)) {
    if (part.type !== "tool" || part.name !== "shell" || part.state?.status !== "completed") continue
    if (!canShareResult(part.state.input, directory, rules)) continue
    for (const item of part.state.content?.slice(-MAX_RECENT) ?? []) {
      if (item.type === "text" && item.text) results.push(item.text)
    }
  }
  return results
}

/** Only plain commands joined by && can share a compound input. Their combined output stays private. */
function canShareShellInput({ command, workdir }: Record<string, unknown>, directory: string, rules: readonly Rule[]) {
  if (typeof command !== "string" || command.length > MAX_CHARS) return false
  if (!command.includes("&&")) return canShareResult({ command, workdir }, directory, rules)
  if (ruleFor("shell", command, rules)?.effect !== "allow") return false
  const parts = command.split("&&")
  return parts.length <= MAX_ENTRIES && parts.every((part) =>
    /^[\w ./:=+-]+$/.test(part) && canShareResult({ command: part.trim(), workdir }, directory, rules),
  )
}

/** Only a single command has one working directory and one permission to check. */
function canShareResult(input: unknown, directory: string, rules: readonly Rule[]): boolean {
  const { command, workdir = "." } = (input ?? {}) as { command?: unknown; workdir?: unknown }
  if (typeof command !== "string" || command.length > MAX_CHARS || typeof workdir !== "string") return false
  if (hidesAnotherCommand(command) || ruleFor("shell", command, rules)?.effect !== "allow") return false
  const calls = commandsIn(command)
  if (calls.length !== 1 || calls[0].folder) return false
  const folder = relative(directory, absolute(workdir, directory)).split(sep).join("/")
  if (folder && pathProblem(folder, directory, rules)) return false
  const names = calls[0].words.flatMap((word) => word.split(/[=:]/)).filter(Boolean)
  return names.length <= MAX_ENTRIES && names.every((name) =>
    !pathProblem(name, directory, rules) && (!folder || !pathProblem(`${folder}/${name}`, directory, rules)),
  )
}

export function sessionMatches(userMessages: readonly UserMessage[], results: readonly string[], query: string) {
  const needle = query.toLowerCase()
  return {
    userMessages: matchesIn(userMessages, needle, "message"),
    results: matchesIn(results, needle, "line"),
  }
}

function searchableText(message: UserMessage) {
  if (typeof message === "string") return message
  const { agent, user } = message
  return [agent.question, ...agent.options.map((option) => option.description), ...user].join("\n")
}

function matchesIn<T extends UserMessage>(messages: readonly T[], needle: string, unit: "message" | "line"): (T | string)[] {
  const found: (T | string)[] = []
  let remaining = MAX_SEARCH_CHARS
  for (const message of messages.slice(-MAX_RECENT).reverse()) {
    const text = searchableText(message)
    if (text.length > MAX_RESULT_CHARS) continue
    remaining -= text.length
    if (remaining < 0) break
    if (PRIVATE_TEXT.test(text)) continue
    const parts = unit === "line" ? text.split("\n").reverse() : [text]
    for (const part of parts) {
      const index = part.toLowerCase().indexOf(needle)
      if (index < 0) continue
      const whole = unit === "message" && text.length <= MAX_USER_MESSAGE_CHARS
      found.unshift(whole ? message : excerpt(part, index, needle.length))
      if (found.length === MAX_MATCHES) return found
    }
  }
  return found
}
