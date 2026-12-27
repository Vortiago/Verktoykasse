// Decides which calls go to the reviewer. A hook cannot see which rule allowed a call, so an allowed
// call skips review only when it is known to be routine. Anything unknown is reviewed.
import { commandsIn } from "./commands.ts"
import { isSecretPath } from "./secrets.ts"

export type Effect = "allow" | "ask" | "deny"

export interface Request {
  effect: Effect
  action: string
  resources: readonly string[]
}

const READ_ONLY_ACTIONS = new Set([
  "read",
  "glob",
  "grep",
  "skill",
  "question",
  "opencode_list_mcp_resources",
  // Checked before the read, edit or shell check that says what the call does there.
  "external_directory",
  // The subagent's own calls are reviewed one by one.
  "subagent",
])

const PROTECTED_FILE =
  /(^|\/)(\.git|\.github|\.githooks|\.husky|\.opencode|\.claude|\.codex|\.vscode)\/|(^|\/)(AGENTS|CLAUDE)(\.local)?\.md$|(^|\/)auto-mode\.md$|(^|\/)opencode\.jsonc?$/

// These tools run project code. Only a plain relative path and a flag listed here stay routine,
// because a flag such as `--config` or `-exec` can load code from anywhere.
const PLAIN_ARGUMENTS =
  /( (--?(v+|q|x|s|l|k|run|fix|check|write|coverage|verbose|quiet|release|race|short|all|noEmit|strict|count=\d+|tb=\w+)|(?!\S*\.\.\/)[\w.@][\w./:@-]*))*$/
const CODE_RUNNING_TOOLS = [
  /^(npx )?(eslint|prettier|biome|pytest|jest|vitest|mypy)/,
  /^(npm|pnpm|yarn) test/,
  /^cargo (build|test|check|clippy|fmt)/,
  /^go (build|test|vet|fmt)/,
  /^dotnet (build|test)/,
].map((tool) => new RegExp(tool.source + PLAIN_ARGUMENTS.source))

const ROUTINE_COMMANDS = [
  /^(ls|cat|head|tail|grep|wc|file|pwd|echo|which|stat|du|df|diff|cut|tr|basename|dirname|realpath|true|cd|mkdir|touch)( |$)/,
  /^rg(?!.* --(pre|hostname-bin))( |$)/,
  /^find(?!.* -(exec|ok|delete|fprint|fls))( |$)/,
  /^sed -n '?[\d,$]+p'?( [^\s-]\S*)*$/,
  /^git (status|diff|log|show|rev-parse|merge-base|blame|ls-files)(?!.* --(out|ext|textc))( |$)/,
  /^git add(?!.* (--force|-[a-zA-Z]*f))( |$)/,
  /^git fetch( (--all|--prune|--tags|-p|-q|\w[\w./-]*))*$/,
  /^git branch( (-a|-r|-v|-vv|--all|--list|--show-current))*$/,
  /^git (remote -v|worktree list|stash list)$/,
  /^(npx )?(tsc|ruff)( |$)/,
  ...CODE_RUNNING_TOOLS,
]

/** `targets` are the real files the call reaches, or null when they are unknown. */
export function needsReview({ effect, action, resources }: Request, targets: readonly string[] | null = []): boolean {
  if (effect === "deny") return false
  if (effect === "ask" || targets === null) return true
  if (action === "edit") return [...resources, ...targets].some(isGuardedEdit)
  if (targets.some(isSecretPath)) return true
  if (action === "shell") return !resources.every(isRoutineCommand)
  if (action === "read") return resources.some(isSecretPath)
  return !READ_ONLY_ACTIONS.has(action)
}

function isGuardedEdit(nativePath: string): boolean {
  const path = nativePath.replaceAll("\\", "/")
  const isOutsideProject = /^([/~]|[a-z]:)/i.test(path) || path.split("/").includes("..")
  return isOutsideProject || PROTECTED_FILE.test(path) || isSecretPath(path)
}

function isRoutineCommand(command: string): boolean {
  const text = command.trim()
  if (hidesAnotherCommand(text)) return false
  if (text.split(/[\s'"=:]+/).some(isSecretPath)) return false
  // The shell removes quotes and extra space before a program sees its options, so this does too.
  const plain = commandsIn(text)[0]?.words.join(" ") ?? ""
  return [text, plain].every((form) => ROUTINE_COMMANDS.some((pattern) => pattern.test(form)))
}

/** True for a redirect, a substitution, a brace list, a second command, or quoting too complex. */
function hidesAnotherCommand(command: string): boolean {
  const unquoted = command
    .replace(/'[^']*'|"[^"$`\\]*"/g, "")
    .replace(/&?\d?>\s*\/dev\/null|\d?>&\d/g, "")
  return /[;&|<>`\n"'\\$(){}]/.test(unquoted)
}
