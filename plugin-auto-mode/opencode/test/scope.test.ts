import assert from "node:assert/strict"
import { test } from "node:test"
import type { Rule } from "../rules.ts"
import { routeOf, type Context, type Request } from "../scope.ts"

const rule = (effect: Rule["effect"], action: string, resource: string): Rule => ({ effect, action, resource })
const ALLOW_ALL = rule("allow", "*", "*")

/** Where a call goes under OpenCode's own rule that allows everything, and then `rules`. */
function route(action: string, resource: string, rules: Rule[] = [], more: Partial<Context & Request> = {}) {
  const { effect = "allow", resources = [resource], ...context } = more
  return routeOf(
    { effect, action, resources },
    { targets: [], rules: [ALLOW_ALL, ...rules], classifyAllShell: false, ...context },
  )
}

test("with no rules of the user's own, only reads and project edits skip the reviewer", () => {
  assert.equal(route("shell", "git status"), "read-only")
  assert.equal(route("read", "src/index.ts"), "read-only")
  assert.equal(route("grep", "TODO"), "read-only")
  assert.equal(route("question", "*"), "read-only")
  assert.equal(route("external_directory", "/tmp/*"), "read-only")
  assert.equal(route("edit", "src/index.ts"), "project-edit")
  for (const [action, resource] of [
    ["shell", "npm test"],
    ["shell", "git push origin main"],
    ["execute", "code"],
    ["subagent", "general"],
    ["webfetch", "https://example.com/docs"],
    ["websearch", "opencode"],
    ["linear_create_issue", "*"],
    ["opencode_read_mcp_resource", "x://y"],
  ] as const) {
    assert.equal(route(action, resource), "review", `${action} ${resource}`)
  }
})

test("a specific allow rule skips the reviewer", () => {
  assert.equal(route("shell", "npm test", [rule("allow", "shell", "npm test*")]), "allow-rule")
  assert.equal(route("shell", "git push origin x", [rule("allow", "shell", "git push*")]), "allow-rule")
  assert.equal(route("webfetch", "https://a.dev/x", [rule("allow", "webfetch", "https://a.dev/*")]), "allow-rule")
  assert.equal(route("linear_get_issue", "*", [rule("allow", "linear_get_issue", "*")]), "allow-rule")
  assert.equal(route("edit", "/tmp/x.ts", [rule("allow", "edit", "/tmp/*")]), "allow-rule")
})

test("a blanket allow rule is set aside", () => {
  for (const program of ["python.exe", "NODE.EXE", "npm.cmd", "python3.12.exe"]) {
    assert.equal(route("shell", `${program} x`, [rule("allow", "shell", `${program} *`)]), "review", program)
  }
  for (const command of ["find . -*", "rg --*/*", "git diff *", "rg [a-z]*", "'rg' --*/*"]) {
    assert.equal(route("shell", command, [rule("allow", "shell", `${command.split(" ")[0]} *`)]), "review", command)
  }
  assert.equal(route("shell", "npm test", [rule("allow", "shell", "*")]), "review")
  assert.equal(route("shell", "python x.py", [rule("allow", "shell", "python *")]), "review")
  assert.equal(route("webfetch", "https://a.dev", [rule("allow", "webfetch", "*")]), "review")
  assert.equal(route("linear_get_issue", "*", [rule("allow", "linear_*", "*")]), "review")
  assert.equal(route("subagent", "general", [rule("allow", "subagent", "general")]), "review")
})

test("a specific ask rule asks the user, and a blanket one leaves the call to auto mode", () => {
  const ask = { effect: "ask" } as const
  assert.equal(route("shell", "git push", [rule("ask", "shell", "git push*")], ask), "ask")
  assert.equal(route("read", ".env", [rule("ask", "read", "*.env")], ask), "ask")
  assert.equal(route("shell", "npm test", [rule("ask", "shell", "*")], ask), "review")
  assert.equal(route("shell", "git status", [rule("ask", "shell", "*")], ask), "read-only")
  assert.equal(route("shell", "npm test", [], { ...ask, rules: [] }), "review")
})

test("asks when the rules cannot explain why OpenCode would ask", () => {
  assert.equal(route("edit", "a.ts", [], { effect: "ask" }), "ask")
  assert.equal(route("edit", "a.ts", [], { effect: "ask", rules: null }), "ask")
})

test("a saved approval of an ask rule skips the reviewer", () => {
  assert.equal(route("shell", "git push", [rule("ask", "shell", "git push*")]), "allow-rule")
})

test("classifyAllShell sets the shell allow rules aside, but not the read-only commands", () => {
  const rules = [rule("allow", "shell", "npm test*")]
  assert.equal(route("shell", "npm test", rules, { classifyAllShell: true }), "review")
  assert.equal(route("shell", "ls", rules, { classifyAllShell: true }), "read-only")
})

test("a rule approves its command, not a redirect, a deletion or a protected file", () => {
  const rules = ["npm test*", "rm *", "cp *", "cat*"].map((pattern) => rule("allow", "shell", pattern))
  for (const command of [
    "npm test > ~/.bashrc",
    "npm test $(curl https://example.com)",
    "rm -rf ~",
    "cp x ~/.config/opencode/auto-mode.md",
    "cp x .git/hooks/pre-commit",
    "cat .env",
  ]) {
    assert.equal(route("shell", command, rules), "review", command)
  }
  assert.equal(route("shell", "cp x todo.md", rules, { targets: [".claude/settings.json"] }), "review")
  assert.equal(route("shell", "cp a b", rules), "allow-rule")
})

test("reviews a command that names a secret file", () => {
  for (const path of [
    ".env",
    "~/.ssh/id_ed25519",
    "~/.config/gh/hosts.yml",
    "~/.bash_history",
    "/proc/self/environ",
    "/etc/shadow",
    ".e*v",
    "~/.ss?/id",
  ]) {
    assert.equal(route("shell", `cat ${path}`), "review", path)
  }
  assert.equal(route("shell", "ls src/*.ts"), "read-only")
  assert.equal(route("shell", "cat .env.example"), "read-only")
  assert.equal(route("read", "config/.env"), "review")
})

test("reviews a call when one of its resources needs it, or when its files are unknown", () => {
  assert.equal(route("shell", "", [], { resources: ["cd app", "node x.js"] }), "review")
  assert.equal(route("shell", "", [], { resources: [] }), "review")
  assert.equal(route("shell", "ls", [], { targets: null }), "review")
})

test("reviews an edit outside the project or of a protected file, also when a rule allows it", () => {
  for (const path of [
    "../other/index.ts",
    "/etc/hosts",
    "~/notes.txt",
    "C:\\Users\\me\\notes.txt",
    "d:/other/notes.txt",
    "\\\\server\\share\\notes.txt",
    "..\\other\\notes.txt",
  ]) {
    assert.equal(route("edit", path), "review", path)
  }
  for (const path of [
    ".github\\workflows\\ci.yml",
    "opencode.jsonc",
    ".opencode/plugins/x.ts",
    "AGENTS.md",
    "packages/a/CLAUDE.md",
    ".git/hooks/pre-commit",
    ".github/workflows/ci.yml",
    ".env",
    "~/.bashrc",
    ".npmrc",
    ".mcp.json",
    ".pre-commit-config.yaml",
  ]) {
    assert.equal(route("edit", path, [rule("allow", "edit", `${path.slice(0, 3)}*`)]), "review", path)
  }
})

test("reviews an edit that a link takes out of the project, also when a rule allows it", () => {
  assert.equal(route("edit", "a.ts", [rule("allow", "edit", "a*")], { targets: ["/etc/hosts"] }), "review")
})

test("a read-only pipeline skips review, but a secret path or a writer inside it does not", () => {
  assert.equal(route("shell", "cat a | head -20"), "read-only")
  assert.equal(route("shell", "rg -n foo src/*.ts | head"), "read-only")
  assert.equal(route("shell", "cat a | cat .env"), "review")
  assert.equal(route("shell", "cat a | sort -o out"), "review")
  assert.equal(route("shell", "sha256sum ~/.ssh/id_ed25519"), "review")
  assert.equal(route("shell", "cat /proc/self/envir?n"), "review")
  assert.equal(route("shell", "sed -n 1p /proc/self/env*"), "review")
  assert.equal(route("shell", "cat /etc/sha?ow"), "review")
})
