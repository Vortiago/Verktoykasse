// The built-in read-only commands: Codex's `is_safe_command.rs` and Claude Code's "Read-only commands"
// list, plus common local read tools. Extra checks keep the options that write or run code out.
import { commandsIn } from "./commands.ts"

// `uniq` is on Codex's list, but its second argument is a file it writes.
const READ_ONLY_PROGRAMS = new Set([
  ...["cat", "cd", "cut", "echo", "expr", "false", "grep", "head", "id", "ls", "nl", "numfmt", "paste", "pwd"],
  ...["rev", "seq", "stat", "tac", "tail", "tr", "true", "uname", "wc", "which", "whoami", "printf"],
  ...["diff", "du", "readlink", "df", "free", "sha256sum", "md5sum"],
])

// These options run a program or write a file.
const UNSAFE_OPTIONS: Record<string, RegExp> = {
  base64: /^(-o|--output)/,
  date: /^-[^-]*s|^--s/,
  find: /^-(exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/,
  rg: /^(--pre|--hostname-bin)(=|$)|^--search-zip$|^-[a-zA-Z]*z/,
  sort: /^-[^-]*o|^--[oc]/,
}
// Git accepts a shortened option, such as `--outp`.
const UNSAFE_GIT_OPTION = /^--(ou|ext|textc|exec)/
const READ_ONLY_GIT = new Set(["status", "log", "diff", "show"])
const GIT_BRANCH_QUERY = /^(--list|-l|--show-current|-a|--all|-r|--remotes|-v|-vv|--verbose|--format=.*)$/
const SED_PRINT = /^\s*\d+(,\d+)?p(\s*;\s*\d+(,\d+)?p)*\s*$/

export function isReadOnlyCommand(command: string): boolean {
  if (hasUnsafeSyntax(command)) return false
  const calls = commandsIn(command)
  if (!calls.length) return false
  const allPlainReadOnly = calls.every(({ words }) => READ_ONLY_PROGRAMS.has(words[0] ?? ""))
  if (hasUnsafeGlob(command, allPlainReadOnly)) return false
  return calls.every(({ words }) => isReadOnlyWords(words))
}

function isReadOnlyWords(words: readonly string[]): boolean {
  const [program = "", ...args] = words
  if (program === "command") return args[0] === "-v" || args[0] === "-V"
  if (READ_ONLY_PROGRAMS.has(program)) return true
  if (program === "git") return isReadOnlyGit(args)
  if (program === "sed") return isReadOnlySed(args)
  if (!Object.hasOwn(UNSAFE_OPTIONS, program)) return false
  return !args.some((arg) => UNSAFE_OPTIONS[program]?.test(arg))
}

function isReadOnlySed(args: readonly string[]): boolean {
  if (args[0] !== "-n") return false
  const scripts: string[] = []
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "-e") {
      const script = args[index + 1]
      if (script === undefined) return false
      scripts.push(script)
      index += 1
    } else if (/^-e./.test(arg)) {
      scripts.push(arg.slice(2))
    } else if (arg.startsWith("-")) {
      return false
    } else if (!scripts.length) {
      scripts.push(arg)
    }
    // Later words are input files.
  }
  return scripts.length > 0 && scripts.every((script) => SED_PRINT.test(script))
}

function isReadOnlyGit(args: readonly string[]): boolean {
  const [subcommand = "", ...options] = args[0] === "--no-pager" ? args.slice(1) : args
  if (subcommand === "branch") return options.every((option) => GIT_BRANCH_QUERY.test(option))
  return READ_ONLY_GIT.has(subcommand) && !options.some((option) => UNSAFE_GIT_OPTION.test(option))
}

/** True for a redirect, a substitution, a brace list, a second command, or quoting too complex. */
export function hidesAnotherCommand(command: string): boolean {
  const unquoted = unquotedCommand(command)
  // An unquoted glob can expand to an option that runs code or writes a file.
  if (/[*?[]/.test(unquoted) && !READ_ONLY_PROGRAMS.has(commandsIn(command)[0]?.words[0] ?? "")) return true
  return /[;&|<>`\n"'\\$(){}]/.test(unquoted)
}

/** True for chaining, redirects, substitutions, subshells or quoting that can hide another command. Pipes are allowed. */
function hasUnsafeSyntax(command: string): boolean {
  const unquoted = unquotedCommand(command)
  if (/[;&<>`\n"'\\$(){}]/.test(unquoted)) return true
  // `||`, a leading pipe or a trailing pipe is not a simple pipeline.
  return unquoted.split("|").some((part) => !part.trim())
}

function unquotedCommand(command: string): string {
  return command
    .trim()
    .replace(/'[^']*'|"[^"$`\\]*"/g, "")
    .replace(/&?\d?>\s*\/dev\/null(?=\s|$)|\d?>&\d/g, "")
}

/** A glob is safe when its prefix stops expansion from producing an option; plain read-only programs ignore options. */
function hasUnsafeGlob(command: string, allPlainReadOnly: boolean): boolean {
  if (allPlainReadOnly) return false
  for (const word of unquotedCommand(command).split(/[\s|]+/)) {
    const glob = word.search(/[*?[]/)
    if (glob < 0) continue
    const prefix = word.slice(0, glob)
    if (!prefix || prefix.startsWith("-")) return true
  }
  return false
}
