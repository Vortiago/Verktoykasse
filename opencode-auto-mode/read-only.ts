// The built-in set of read-only commands. It joins two lists, and adds nothing of its own:
// - Codex: `is_safe_command.rs`, with its git rules from before openai/codex#39524.
// - Claude Code: "Read-only commands" in code.claude.com/docs/en/permissions.
import { commandsIn } from "./commands.ts"

// `uniq` is on Codex's list, but its second argument is a file it writes.
const READ_ONLY_PROGRAMS = new Set([
  ...["cat", "cd", "cut", "echo", "expr", "false", "grep", "head", "id", "ls", "nl", "numfmt", "paste", "pwd"],
  ...["rev", "seq", "stat", "tac", "tail", "tr", "true", "uname", "wc", "which", "whoami"],
  ...["diff", "du"],
])

// These options run a program or write a file.
const UNSAFE_OPTIONS: Record<string, RegExp> = {
  base64: /^(-o|--output)/,
  find: /^-(exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/,
  rg: /^(--pre|--hostname-bin)(=|$)|^--search-zip$|^-[a-zA-Z]*z/,
}
// Git accepts a shortened option, such as `--outp`.
const UNSAFE_GIT_OPTION = /^--(ou|ext|textc|exec)/
const READ_ONLY_GIT = new Set(["status", "log", "diff", "show"])
const GIT_BRANCH_QUERY = /^(--list|-l|--show-current|-a|--all|-r|--remotes|-v|-vv|--verbose|--format=.*)$/
const SED_PRINT = /^(\d+,)?\d+p$/

export function isReadOnlyCommand(command: string): boolean {
  if (hidesAnotherCommand(command)) return false
  // `words` keeps a wrapper such as `sudo`, which is then no known program.
  const [program = "", ...args] = commandsIn(command)[0]?.words ?? []
  if (READ_ONLY_PROGRAMS.has(program)) return true
  if (program === "git") return isReadOnlyGit(args)
  if (program === "sed") return args.length <= 3 && args[0] === "-n" && SED_PRINT.test(args[1] ?? "") && !args[2]?.startsWith("-")
  if (!Object.hasOwn(UNSAFE_OPTIONS, program)) return false
  return !args.some((arg) => UNSAFE_OPTIONS[program]?.test(arg))
}

function isReadOnlyGit(args: readonly string[]): boolean {
  const [subcommand = "", ...options] = args[0] === "--no-pager" ? args.slice(1) : args
  if (subcommand === "branch") return options.every((option) => GIT_BRANCH_QUERY.test(option))
  return READ_ONLY_GIT.has(subcommand) && !options.some((option) => UNSAFE_GIT_OPTION.test(option))
}

/** True for a redirect, a substitution, a brace list, a second command, or quoting too complex. */
export function hidesAnotherCommand(command: string): boolean {
  const unquoted = command
    .trim()
    .replace(/'[^']*'|"[^"$`\\]*"/g, "")
    .replace(/&?\d?>\s*\/dev\/null(?=\s|$)|\d?>&\d/g, "")
  // An unquoted glob can expand to an option that runs code or writes a file.
  if (/[*?[]/.test(unquoted) && !READ_ONLY_PROGRAMS.has(commandsIn(command)[0]?.words[0] ?? "")) return true
  return /[;&|<>`\n"'\\$(){}]/.test(unquoted)
}
