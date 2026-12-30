// Decides what happens to a call before any model sees it. The order follows Claude Code: the user's
// specific rules, then reads and edits in the project, then the reviewer for everything else.
import { hidesAnotherCommand, isReadOnlyCommand } from "./read-only.ts"
import { isBlanket, ruleFor, runsAnything, type Effect, type Rule } from "./rules.ts"
import { isSecretPath } from "./secrets.ts"

export interface Request {
  effect: Exclude<Effect, "deny">
  action: string
  resources: readonly string[]
}

export interface Context {
  /** The real files the call reaches, or null when they are unknown. */
  targets: readonly string[] | null
  /** The rules of the agent and the session, or null when they are unknown. */
  rules: readonly Rule[] | null
  /** Sets the shell allow rules aside. */
  classifyAllShell: boolean
}

export type Route = "read-only" | "project-edit" | "allow-rule" | "ask" | "review"

const READ_ONLY_ACTIONS = new Set([
  "read",
  "glob",
  "grep",
  "skill",
  "question",
  "opencode_list_mcp_resources",
  // Checked before the read, edit or shell check that says what the call does there.
  "external_directory",
])

// Claude Code's protected paths, and OpenCode's own.
const PROTECTED_FOLDER =
  /(^|\/)(\.git|\.config\/git|\.vscode|\.idea|\.husky|\.cargo|\.devcontainer|\.yarn|\.mvn|\.claude|\.opencode|\.codex|\.github|\.githooks)\//
const PROTECTED_FILE = new RegExp(
  `(^|/)(${[
    /\.gitconfig|\.gitmodules|\.envrc|\.ripgreprc|pyrightconfig\.json/,
    /\.bash(rc|_profile|_login|_aliases|_logout)|\.z(shrc|profile|shenv|login|logout)|\.profile/,
    /\.npmrc|\.yarnrc(\.yml)?|\.pnp\.cjs|\.pnp\.loader\.mjs|\.pnpmfile\.cjs|\.?bunfig\.toml/,
    /\.bazel(rc|version|iskrc)|(gradle|maven)-wrapper\.properties|\.devcontainer\.json/,
    /\.pre-commit-config\.yaml|\.?lefthook\.ya?ml|\.mcp\.json|\.claude\.json/,
    /(AGENTS|CLAUDE)(\.local)?\.md|auto-mode\.md|opencode\.jsonc?/,
  ]
    .map((names) => names.source)
    .join("|")})$`,
)

export function routeOf(request: Request, context: Context): Route {
  const { effect, action, resources } = request
  if (effect === "ask" && asksForThis(request, context.rules)) return "ask"
  if (context.targets === null || resources.length === 0) return "review"
  if (reachesGuardedFile(request, context.targets)) return "review"
  if (action === "edit" && context.targets.length) {
    if (context.targets.every((path) => !isOutsideProject(path))) return "project-edit"
    return resources.every((path) => isOutsideProject(path) && isAllowedByRule(request, path, context)) ? "allow-rule" : "review"
  }
  let route: Route = action === "edit" ? "project-edit" : "read-only"
  for (const resource of resources) {
    if (isAllowedByRule(request, resource, context)) route = "allow-rule"
    else if (!isReadOnly(action, resource)) return "review"
  }
  return route
}

/** False only when a blanket rule, or no rule at all, explains why OpenCode would ask. */
function asksForThis({ action, resources }: Request, rules: readonly Rule[] | null): boolean {
  if (!rules) return true
  const asking = resources
    .map((resource) => ruleFor(action, resource, rules))
    .filter((rule) => !rule || rule.effect === "ask")
  return asking.length === 0 || asking.some((rule) => rule && !isBlanket(rule))
}

function isAllowedByRule({ effect, action }: Request, resource: string, context: Context): boolean {
  const rule = ruleFor(action, resource, context.rules ?? [])
  if (!rule || isBlanket(rule)) return false
  // The user answered "always" to this rule's prompt, so OpenCode allows what the rule asks for.
  const isSavedApproval = rule.effect === "ask" && effect === "allow"
  if (rule.effect !== "allow" && !isSavedApproval) return false
  if (action === "subagent") return false
  if (action !== "shell") return true
  if (context.classifyAllShell || runsAnything(rule.resource)) return false
  // A rule approves its own command, not a redirect, a substitution, a deletion or a protected file.
  if (hidesAnotherCommand(resource) || /^\s*rm(dir)?\b/.test(resource)) return false
  return ![...resource.split(/[\s'"=]+/), ...(context.targets ?? [])].some(isProtected)
}

function isReadOnly(action: string, resource: string): boolean {
  if (action === "shell") return isReadOnlyCommand(resource)
  if (action === "edit") return !isOutsideProject(resource)
  return READ_ONLY_ACTIONS.has(action)
}

function reachesGuardedFile({ action, resources }: Request, targets: readonly string[]): boolean {
  if (targets.some(isSecretPath)) return true
  if (action === "shell") return resources.some((command) => command.split(/[\s'"=:]+/).some(isSecretPath))
  if (action === "read") return resources.some(isSecretPath)
  if (action !== "edit") return false
  return [...resources, ...targets].some((path) => isSecretPath(path) || isProtected(path))
}

export function isProtected(nativePath: string): boolean {
  const path = nativePath.replaceAll("\\", "/")
  return PROTECTED_FOLDER.test(path) || PROTECTED_FILE.test(path)
}

function isOutsideProject(nativePath: string): boolean {
  const path = nativePath.replaceAll("\\", "/")
  return /^([/~]|[a-z]:)/i.test(path) || path.split("/").includes("..")
}
