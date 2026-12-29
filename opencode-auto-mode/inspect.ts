// The reviewer can request project files, the current temporary script or earlier evidence in this session.
import { constants } from "node:fs"
import { lstat, open, opendir, readlink, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { absolute, commandsIn } from "./commands.ts"
import {
  clip, excerpt, MAX_ACTION_CHARS, MAX_ARGUMENT_CHARS, MAX_USER_MESSAGE_CHARS, previewInputs, priorInputs, toolPart,
  type Inspect, type Message, type PriorInput, type UserMessage,
} from "./evidence.ts"
import { fileFailure, FileUnavailable, readShownFile } from "./files.ts"
import { mayPushSecret } from "./git-files.ts"
import type { ToolSource } from "./host.ts"
import { hidesAnotherCommand } from "./read-only.ts"
import { ruleFor, type Rule } from "./rules.ts"
import { isProtected } from "./scope.ts"
import { isSecretPath } from "./secrets.ts"

interface Context {
  directory: string
  rules: readonly Rule[] | null
  messages: readonly Message[]
  userMessages: readonly UserMessage[]
  source?: ToolSource
  hooks?: readonly string[]
  /** Only a matching tool input can grant a temporary script lookup. */
  command?: string
  /** The permission alone can restrict a call, including one inside Code Mode. */
  shell?: string
  workdir?: string | null
}

const SCRIPT_FOLDER = "/tmp/opencode/"
// Linux names are case-sensitive. A versioned interpreter can also live in a virtual environment.
const SCRIPT_INTERPRETER = /^(?:[\w./+-]*\/)?(python|node)(?:\d+(?:\.\d+)*)?$/
// Give the reviewer the whole script or decline the lookup. Clipping could hide a side effect.
const MAX_SCRIPT_BYTES = 64_000
const MAX_CHARS = 8_000
const MAX_ENTRIES = 60
const MAX_RECENT = 50
const MAX_MATCHES = 3
const MAX_RESULT_CHARS = 64_000
const MAX_SEARCH_CHARS = 256_000
const PRIVATE_TEXT = /\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*\S|bearer\s+\S|:\/\/[^/\s]+:[^/\s]+@/i

class ScriptTooLarge extends FileUnavailable {
  constructor(bytes: number) {
    super("too-large", { bytes, limit: MAX_SCRIPT_BYTES })
    this.message = `temporary script unavailable: exceeds ${MAX_SCRIPT_BYTES.toLocaleString("en-GB")} bytes`
  }
}

function checkText(text: string) {
  const match = PRIVATE_TEXT.exec(text)
  if (!match) return
  if (text.includes("\0")) throw new FileUnavailable("binary")
  let line = 1
  for (let i = 0; i < match.index; i++) {
    if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n")) line++
  }
  throw new FileUnavailable("private-text", { line })
}

function checkFile(file: { isFile(): boolean; nlink: number }) {
  if (!file.isFile()) throw new FileUnavailable("not-file")
  if (file.nlink !== 1) throw new FileUnavailable("multiple-links")
}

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
      if (request.tool === "read_file" && script && request.path === script.path) {
        if (script.blocked) throw new FileUnavailable(script.blocked)
        return await readTemporaryScript(script.path)
      }
      const root = await realpath(context.directory)
      const path = projectPath(request.path, root)
      const hooks = request.tool === "read_file" ? context.hooks : undefined
      const blocked = pathProblem(path, root, context.rules, hooks)
      if (blocked) throw new FileUnavailable(blocked)
      const target = join(root, path)
      if (await realpath(target) !== target) throw new FileUnavailable("link-or-alias")
      if (request.tool === "list_files") return await listing(target, path, root, context.rules)
      checkFile(await lstat(target))
      const text = await readShownFile(target)
      checkText(text)
      return clip(text, MAX_CHARS)
    } catch (error) {
      throw fileFailure(error)
    }
  }
  return { recentToolCalls, temporaryScript, ...shellEvidence(context, calls), inspect }
}

export function shellEvidence({ shell, directory, workdir }: Pick<Context, "shell" | "directory" | "workdir">, calls: readonly PriorInput[]) {
  if (!shell) return {}
  return { possibleSecretPush: mayPushSecret({ command: shell, workdir, directory }, calls) }
}

function temporaryScriptFor({ command, rules }: Context) {
  if (process.platform !== "linux" || !command) return
  const path = literalScriptPath(command)
  if (!path) return
  const allowed = rules && ruleFor("external_directory", join(dirname(path), "*"), rules)?.effect === "allow"
  const blocked = allowed ? pathProblem(path.slice(1), "/", rules) : "permission"
  return { path, blocked }
}

function literalScriptPath(command: string) {
  if (command.length > MAX_ACTION_CHARS || !command.includes(SCRIPT_FOLDER)) return
  // Only spaces and tabs separate shell words. The general command parser also splits on other whitespace.
  if (/[^\S \t]/.test(command) || hidesAnotherCommand(command)) return
  // Only literal assignments may precede the interpreter. A quoted name can be a command.
  const direct = command.trimStart().replace(/^(?:[A-Za-z_]\w*=[\w./:+,-]*[ \t]+)+/, "")
  const [call, next] = commandsIn(direct)
  if (!call || next) return
  const [program, path] = call.words
  if (!path?.startsWith(SCRIPT_FOLDER) || path.length > MAX_ARGUMENT_CHARS) return
  const interpreter = SCRIPT_INTERPRETER.exec(program)?.[1]
  const isPython = interpreter === "python" && path.endsWith(".py")
  const isNode = interpreter === "node" && /\.[cm]?[jt]s$/.test(path)
  if (isPython || isNode) return path
}

async function readTemporaryScript(path: string): Promise<string> {
  if (await realpath(path) !== path) throw new FileUnavailable("link-or-alias")
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    // A parent folder in /tmp can change between realpath and open. Check the file we actually opened.
    if (await readlink(`/proc/self/fd/${file.fd}`) !== path) throw new FileUnavailable("changed")
    const info = await file.stat()
    checkFile(info)
    if (info.size > MAX_SCRIPT_BYTES) throw new ScriptTooLarge(info.size)
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await file.read(bytes)
    if (bytesRead !== info.size) throw new FileUnavailable("changed")
    const text = decodeScript(bytes.subarray(0, bytesRead))
    checkText(text)
    return text
  } finally {
    await file.close()
  }
}

function decodeScript(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new FileUnavailable("invalid-utf8")
  }
}

/** Strip only a literal project prefix. Resolving first could hide a link or a parent component. */
export function projectPath(path: string, root: string) {
  if (path.startsWith("./")) return path.slice(2) || "."
  if (path.startsWith(SCRIPT_FOLDER)) return path
  if (path === root || path === root + sep) return "."
  return path.startsWith(root + sep) ? path.slice(root.length + 1) : path
}

function pathProblem(path: string, root: string, rules: Context["rules"], hooks?: readonly string[]): FileUnavailable["reason"] | undefined {
  if (!rules) return "permission"
  if (path.startsWith(SCRIPT_FOLDER)) return "ineligible-script"
  if (/^[~/]/.test(path)) return "outside-project"
  if (!path || /[\\:\0]/.test(path)) return "invalid-path"
  const parts = path.split("/")
  if (parts.includes("..")) return "outside-project"
  if (parts.includes("")) return "invalid-path"
  if (isSecretPath(path)) return "secret-path"
  const hidden = path !== "." && parts.some((part) => part.startsWith("."))
  if ((hidden || isProtected(path)) && !hooks?.includes(path)) return "protected-path"
  if (!permitted(path, root, rules, ["read", "glob"])) return "permission"
}

function permitted(path: string, root: string, rules: readonly Rule[], actions: string[]): boolean {
  let current = ""
  for (const part of path.split("/")) {
    current = current ? `${current}/${part}` : part
    for (const name of [current, join(root, current)]) {
      if (actions.some((action) => ruleFor(action, name, rules)?.effect !== "allow")) return false
    }
  }
  return true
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
    if (pathProblem(child, root, rules) || entry.isSymbolicLink()) continue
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
