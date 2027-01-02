// Apply the agent's read and glob rules to each component of a path selected by Full.
import { isAbsolute, join, relative, sep } from "node:path"
import { absolute } from "./commands.ts"
import { FileUnavailable } from "./files.ts"
import { ruleFor, type Rule } from "./rules.ts"
import { isProtected } from "./scope.ts"
import { isSecretPath, PRIVATE_TEXT } from "./secrets.ts"

export const TEMPORARY_ROOT = "/tmp/opencode/"
type Rules = readonly Rule[] | null

/** Strip only a literal project prefix. Resolving first could hide a link or a parent component. */
function projectPath(path: string, root: string) {
  if (path.startsWith("./")) return path.slice(2) || "."
  if (path.startsWith(TEMPORARY_ROOT)) return path
  if (path === root || path === root + sep) return "."
  return path.startsWith(root + sep) ? path.slice(root.length + 1) : path
}

export function pathProblem(path: string, root: string, rules: Rules, exceptions?: readonly string[]): FileUnavailable["reason"] | undefined {
  if (!rules) return "permission"
  if (path.startsWith(TEMPORARY_ROOT)) return "ineligible-script"
  if (/^[~/]/.test(path)) return "outside-project"
  if (!path || /[\\:\0]/.test(path)) return "invalid-path"
  const parts = path.split("/")
  if (parts.includes("..")) return "outside-project"
  if (parts.includes("")) return "invalid-path"
  if (isSecretPath(path) || PRIVATE_TEXT.test(path)) return "secret-path"
  const hidden = path !== "." && parts.some((part) => part.startsWith("."))
  if ((hidden || isProtected(path)) && !exceptions?.includes(path)) return "protected-path"
  if (!permitted(path, root, rules, ["read", "glob"])) return "permission"
}

export function permitted(path: string, root: string, rules: readonly Rule[], actions: string[]): boolean {
  let current = ""
  for (const part of path.split("/")) {
    current = current ? `${current}/${part}` : part
    for (const name of [current, join(root, current)]) {
      if (actions.some((action) => ruleFor(action, name, rules)?.effect !== "allow")) return false
    }
  }
  return true
}

export function externalFolderAllowed(folder: string, rules: Rules) {
  return rules !== null && ruleFor("external_directory", join(folder, "*"), rules)?.effect === "allow"
}

/** A plain project guide is readable on request. It stays protected from edits and general history searches. */
export function projectFileProblem(path: string, root: string, rules: Rules, hooks?: readonly string[]) {
  const guide = /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(path) && !path.split("/").some((part) => part.startsWith("."))
  return pathProblem(path, root, rules, guide ? [path] : hooks)
}

export interface FileContext {
  directory: string
  rules: Rules
  /** Only a shell input that matches this permission can identify a working directory or temporary file. */
  command?: string
  workdir?: string | null
  hooks?: readonly string[]
}

/** Bare names start at the project. An explicit ./ lets Full select the shell's working directory. */
export function requestedPath(request: string, { directory, command, workdir }: FileContext) {
  const project = { root: directory, path: projectPath(request, directory) }
  if (!workdir || !command) return project
  const folder = absolute(workdir, directory)
  const local = relative(directory, folder).split(sep).join("/")
  if (!local) return project
  const outside = local === ".." || local.startsWith("../") || isAbsolute(local)
  if (outside && (request.startsWith("./") || request === folder || request.startsWith(folder + sep))) {
    return { root: folder, path: projectPath(request, folder) }
  }
  if (!request.startsWith("./")) return project
  return { root: directory, path: request === "./" ? local : `${local}/${request.slice(2)}` }
}

const GENERATED_PASSWORD = /^[ \t]*\w*password[ \t]*=[ \t]*secrets\.token_(?:hex|urlsafe)\(\d*\)[ \t]*(?=#|$)/gim
const GENERATED_PASSWORD_FIELD = /(["'])\w*password\1[ \t]*:[ \t]*secrets\.token_(?:hex|urlsafe)\(\d*\)(?=\s*[,}])/gi
const EXAMPLE_API_KEY = /(["'])(?:apiKey|api_key)\1[ \t]*:[ \t]*(["'])example\2(?=\s*[,}])/g

export function checkText(path: string, text: string) {
  // Preserve line numbers for the log. Full gets the original source only if the entire file passes.
  if (path.endsWith(".py")) {
    text = text
      .replace(GENERATED_PASSWORD, "_")
      .replace(GENERATED_PASSWORD_FIELD, "_")
      .replace(EXAMPLE_API_KEY, "_")
  }
  const match = PRIVATE_TEXT.exec(text)
  if (!match) return
  if (text.includes("\0")) throw new FileUnavailable("binary")
  let line = 1
  for (let i = 0; i < match.index; i++) {
    if (text[i] === "\n" || (text[i] === "\r" && text[i + 1] !== "\n")) line++
  }
  throw new FileUnavailable("private-text", { line })
}

export function checkFile(file: { isFile(): boolean; nlink: number }) {
  if (!file.isFile()) throw new FileUnavailable("not-file")
  if (file.nlink !== 1) throw new FileUnavailable("multiple-links")
}
