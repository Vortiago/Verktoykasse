// Finds the user's permission rule behind a call, and tells a rule about one thing from a blanket one.
// The rules that auto mode sets aside follow Claude Code.
export type Effect = "allow" | "ask" | "deny"

export interface Rule {
  readonly action: string
  readonly resource: string
  readonly effect: Effect
}

const WILDCARD = /[*?]/
// For any other tool, such as one from an MCP server, a rule that names the tool is specific enough.
const BUILT_IN_ACTIONS = new Set([
  ...["shell", "execute", "subagent", "read", "edit", "glob", "grep", "skill"],
  ...["webfetch", "websearch", "external_directory"],
])

const INTERPRETERS = [
  ...["python", "node", "deno", "bun", "ruby", "perl", "php", "lua", "tsx", "ts-node"],
  ...["bash", "sh", "zsh", "fish", "pwsh", "powershell", "cmd", "eval", "source", "osascript"],
]
const RUNNERS = ["npx", "bunx", "uvx", "pipx", "make", "just", "ssh"]
const WRAPPERS = ["env", "sudo", "nohup", "time", "timeout", "nice", "exec", "command", "builtin", "xargs"]
const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "uv", "poetry", "cargo", "go", "dotnet"]
const RUN_COMMANDS = ["run", "run-script", "exec", "x", "dlx", "create", "init"]
// They can send data to any address.
const NETWORK_TOOLS = ["curl", "wget"]
const OPEN_PROGRAMS = [...INTERPRETERS, ...RUNNERS, ...WRAPPERS, ...PACKAGE_MANAGERS, ...NETWORK_TOOLS]

/** The last rule that matches wins, as in OpenCode. Undefined when none does, which asks. */
export function ruleFor(action: string, resource: string, rules: readonly Rule[]): Rule | undefined {
  return rules.findLast((rule) => matches(action, rule.action) && matches(resource, rule.resource))
}

/** OpenCode's own matching: a pattern that ends in ` *` also matches the command with no arguments. */
function matches(text: string, pattern: string): boolean {
  const escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
    .replace(/ \.\*$/, "( .*)?")
  return new RegExp(`^${escaped}$`, process.platform === "win32" ? "si" : "s").test(text.replaceAll("\\", "/"))
}

/** True for a rule about a whole tool, such as OpenCode's own rule that allows everything. */
export function isBlanket({ action, resource }: Rule): boolean {
  return WILDCARD.test(action) || (resource === "*" && BUILT_IN_ACTIONS.has(action))
}

/** True for a shell pattern that can run any code, such as `python *` or `npm run *`. */
export function runsAnything(pattern: string): boolean {
  const wildcard = pattern.search(WILDCARD)
  if (wildcard < 0) return false
  const prefix = pattern.slice(0, wildcard).replaceAll("\\", "/")
  if (/["']/.test(prefix)) return true
  if (/(^|\/)$/.test(prefix) && !prefix.includes(" ")) return true

  const endsInsideWord = !prefix.endsWith(" ")
  // An option, a variable such as `CI=1` or the time after `timeout` does not say what runs.
  const words = prefix.split(/\s+/).filter((word) => !/^$|^-|^\w+=|^\d+[smh]?$/.test(word))
  while (words.length > 1 && WRAPPERS.includes(programName(words[0]))) words.shift()
  const names = (word: string | undefined, known: readonly string[], isLast: boolean) =>
    known.some((name) => name === programName(word) || (isLast && endsInsideWord && name.startsWith(programName(word))))

  if (words.length <= 1) return words.length === 0 || names(words[0], OPEN_PROGRAMS, true)
  const isPackageManager = names(words[0], [...PACKAGE_MANAGERS, "bun", "deno"], false)
  return words.length === 2 && isPackageManager && names(words[1], RUN_COMMANDS, true)
}

/** `.venv/bin/python3.12` is `python`. */
function programName(word = ""): string {
  return (word.split("/").at(-1) ?? "").toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, "").replace(/[\d.]+$/, "")
}
