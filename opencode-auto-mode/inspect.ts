// The reviewer can request project files, the current temporary script or earlier evidence in this session.
import { constants } from "node:fs"
import { lstat, open, opendir, readlink, realpath } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { absolute, commandsIn } from "./commands.ts"
import { clip, MAX_ACTION_CHARS, MAX_ARGUMENT_CHARS, previewInputs, priorInputs, toolPart, type Inspect, type Message, type PriorInput } from "./evidence.ts"
import { readShownFile } from "./files.ts"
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
  userMessages: readonly string[]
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
const MAX_EXCERPT = 1_000
const MAX_RESULT_CHARS = 64_000
const MAX_SEARCH_CHARS = 256_000
const PRIVATE_TEXT = /\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*\S|bearer\s+\S|:\/\/[^/\s]+:[^/\s]+@/i

export class ScriptTooLarge extends Error {
  constructor() {
    super(`temporary script unavailable: exceeds ${MAX_SCRIPT_BYTES.toLocaleString("en-GB")} bytes`)
  }
}

export function inspector(context: Context) {
  const calls = priorInputs(context.messages, context.source)
  const { recentToolCalls, originalInput } = sharedInputs(calls, context)
  const temporaryScript = temporaryScriptFor(context)
  const inspect: Inspect = async (request) => {
    if (request.tool === "get_evidence") {
      if ("inputRef" in request) return originalInput(request.inputRef)
      return sessionMatches(context.userMessages, priorResults(context), request.query)
    }
    try {
      if (request.tool === "read_file" && temporaryScript && request.path === temporaryScript) {
        return await readTemporaryScript(temporaryScript)
      }
      const root = await realpath(context.directory)
      const path = request.path
      const hooks = request.tool === "read_file" ? context.hooks : undefined
      if (!visible(path, root, context.rules, hooks)) throw new Error()
      const target = join(root, path)
      if (await realpath(target) !== target) throw new Error()
      if (request.tool === "list_files") return await listing(target, path, root, context.rules)
      const file = await lstat(target)
      if (!file.isFile() || file.nlink !== 1) throw new Error()
      const text = await readShownFile(target)
      if (PRIVATE_TEXT.test(text)) throw new Error()
      return clip(text, MAX_CHARS)
    } catch (error) {
      if (error instanceof ScriptTooLarge) throw error
      // Neither a file's existence nor its absolute path belongs in a failed lookup.
      throw new Error("requested project evidence is unavailable")
    }
  }
  return { recentToolCalls, temporaryScript, ...shellEvidence(context, calls), inspect }
}

export function shellEvidence({ shell, directory, workdir }: Pick<Context, "shell" | "directory" | "workdir">, calls: readonly PriorInput[]) {
  if (!shell) return {}
  return { possibleSecretPush: mayPushSecret({ command: shell, workdir, directory }, calls) }
}

function temporaryScriptFor({ command, rules }: Context) {
  if (process.platform !== "linux" || !rules || !command) return
  const path = literalScriptPath(command)
  if (!path || ruleFor("external_directory", join(dirname(path), "*"), rules)?.effect !== "allow") return
  if (visible(path.slice(1), "/", rules)) return path
}

function literalScriptPath(command: string) {
  if (command.length > MAX_ACTION_CHARS || !command.includes(SCRIPT_FOLDER)) return
  // Only spaces and tabs separate shell words. The general command parser also splits on other whitespace.
  if (/[^\S \t]/.test(command) || hidesAnotherCommand(command)) return
  const [call, next] = commandsIn(command)
  if (!call || next) return
  const [program, path] = call.words
  if (!path?.startsWith(SCRIPT_FOLDER) || path.length > MAX_ARGUMENT_CHARS) return
  const interpreter = SCRIPT_INTERPRETER.exec(program)?.[1]
  const isPython = interpreter === "python" && path.endsWith(".py")
  const isNode = interpreter === "node" && /\.[cm]?[jt]s$/.test(path)
  if (isPython || isNode) return path
}

async function readTemporaryScript(path: string): Promise<string> {
  if (await realpath(path) !== path) throw new Error()
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    // A parent folder in /tmp can change between realpath and open. Check the file we actually opened.
    if (await readlink(`/proc/self/fd/${file.fd}`) !== path) throw new Error()
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1) throw new Error()
    if (info.size > MAX_SCRIPT_BYTES) throw new ScriptTooLarge()
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await file.read(bytes)
    if (bytesRead !== info.size) throw new Error()
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead))
    if (PRIVATE_TEXT.test(text)) throw new Error()
    return text
  } finally {
    await file.close()
  }
}

function visible(path: string, root: string, rules: Context["rules"], hooks?: readonly string[]): boolean {
  if (!rules || !path || /^[~/]|[\\:\0]/.test(path)) return false
  const parts = path.split("/")
  if (parts.includes("..") || parts.includes("") || isSecretPath(path)) return false
  const hidden = path !== "." && parts.some((part) => part.startsWith("."))
  if ((hidden || isProtected(path)) && !hooks?.includes(path)) return false
  return permitted(path, root, rules, ["read", "glob"])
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
    if (!visible(child, root, rules) || entry.isSymbolicLink()) continue
    if (entry.isDirectory()) names.push(`${entry.name}/`)
    if (entry.isFile() && (await lstat(join(target, entry.name))).nlink === 1) names.push(entry.name)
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
  if (folder && !visible(folder, directory, rules)) return false
  const names = calls[0].words.flatMap((word) => word.split(/[=:]/)).filter(Boolean)
  return names.length <= MAX_ENTRIES && names.every((name) =>
    visible(name, directory, rules) && (!folder || visible(`${folder}/${name}`, directory, rules)),
  )
}

export function sessionMatches(userMessages: readonly string[], results: readonly string[], query: string) {
  const needle = query.toLowerCase()
  return {
    userMessages: matchesIn(userMessages, needle, "message"),
    results: matchesIn(results, needle, "line"),
  }
}

function matchesIn(texts: readonly string[], needle: string, unit: "message" | "line"): string[] {
  const found: string[] = []
  let remaining = MAX_SEARCH_CHARS
  for (const text of texts.slice(-MAX_RECENT).reverse()) {
    if (text.length > MAX_RESULT_CHARS) continue
    remaining -= text.length
    if (remaining < 0) break
    if (PRIVATE_TEXT.test(text)) continue
    const parts = unit === "line" ? text.split("\n").reverse() : [text]
    for (const part of parts) {
      const index = part.toLowerCase().indexOf(needle)
      if (index < 0) continue
      const start = Math.max(0, index - Math.floor((MAX_EXCERPT - needle.length) / 2))
      const end = start + MAX_EXCERPT
      found.unshift(`${start ? "[…]" : ""}${part.slice(start, end)}${end < part.length ? "[…]" : ""}`)
      if (found.length === MAX_MATCHES) return found
    }
  }
  return found
}
