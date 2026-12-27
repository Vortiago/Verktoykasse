// The main reviewer can read project text, list one folder or look up earlier evidence in this session.
import { lstat, opendir, realpath } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { absolute, commandsIn } from "./commands.ts"
import { clip, type Inspect, type Message } from "./evidence.ts"
import { readShownFile } from "./files.ts"
import { hidesAnotherCommand } from "./read-only.ts"
import { ruleFor, type Rule } from "./rules.ts"
import { isProtected } from "./scope.ts"
import { isSecretPath } from "./secrets.ts"

interface Context {
  directory: string
  rules: readonly Rule[] | null
  messages: readonly Message[]
  userMessages: readonly string[]
  currentCallID?: string
  hooks?: readonly string[]
}

const MAX_CHARS = 8_000
const MAX_ENTRIES = 60
const MAX_RECENT = 50
const MAX_MATCHES = 3
const MAX_EXCERPT = 1_000
const MAX_RESULT_CHARS = 64_000
const MAX_SEARCH_CHARS = 256_000
const PRIVATE_TEXT = /\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*\S|bearer\s+\S|:\/\/[^/\s]+:[^/\s]+@/i

export function inspector(context: Context): Inspect {
  return async (request) => {
    if (request.tool === "get_evidence") return sessionMatches(context.userMessages, priorResults(context), request.query)
    try {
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
    } catch {
      // Neither a file's existence nor its absolute path belongs in a failed lookup.
      throw new Error("requested project evidence is unavailable")
    }
  }
}

function visible(path: string, root: string, rules: Context["rules"], hooks?: readonly string[]): boolean {
  if (!rules || !path || /^[~/]|[\\:\0]/.test(path)) return false
  const parts = path.split("/")
  if (parts.includes("..") || parts.includes("") || isSecretPath(path)) return false
  const hidden = path !== "." && parts.some((part) => part.startsWith("."))
  if ((hidden || isProtected(path)) && !hooks?.includes(path)) return false
  let current = ""
  for (const part of parts) {
    current = current ? `${current}/${part}` : part
    for (const name of [current, join(root, current)]) {
      if (ruleFor("read", name, rules)?.effect !== "allow" || ruleFor("glob", name, rules)?.effect !== "allow") return false
    }
  }
  return true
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

function priorResults({ messages, currentCallID, rules, directory }: Context): string[] {
  if (!rules) return []
  const parts = messages.slice(-MAX_RECENT)
    .filter((message) => message.type === "assistant")
    .flatMap((message) => message.content?.slice(-MAX_RECENT) ?? [])
  const current = parts.findIndex((part) => currentCallID && part.id === currentCallID)
  if (currentCallID && current < 0) return []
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

/** Only a single command has one working directory and one permission to check. */
function canShareResult(input: unknown, directory: string, rules: readonly Rule[]): boolean {
  const { command, workdir = "." } = (input ?? {}) as { command?: unknown; workdir?: unknown }
  if (typeof command !== "string" || command.length > MAX_CHARS || typeof workdir !== "string") return false
  if (hidesAnotherCommand(command) || ruleFor("shell", command, rules)?.effect !== "allow") return false
  const calls = commandsIn(command)
  if (calls.length !== 1) return false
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
