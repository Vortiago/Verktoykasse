import assert from "node:assert/strict"
import { test } from "node:test"
import { needsReview } from "../scope.ts"

const allowedShell = (command: string) => needsReview({ effect: "allow", action: "shell", resources: [command] })

test("reviews every call that would prompt, and never a denied one", () => {
  assert.equal(needsReview({ effect: "ask", action: "shell", resources: ["git status"] }), true)
  assert.equal(needsReview({ effect: "deny", action: "shell", resources: ["rm -rf /"] }), false)
})

test("skips an allowed routine command", () => {
  const routine = [
    "git status --short",
    "git diff HEAD~1",
    "ls -la",
    "cat src/index.ts",
    "rg TODO src 2>/dev/null",
    "npm test",
    "npx tsc --noEmit 2>&1",
    "cd packages/app",
    "find . -name '*.ts'",
    "sed -n 1,20p index.ts",
    "npx eslint --fix src",
    "pytest -q tests/test_cart.py",
    "mypy --strict src",
    "go test ./...",
    "cargo test --release",
  ]
  for (const command of routine) assert.equal(allowedShell(command), false, command)
})

test("reviews an allowed command that a broad rule lets through", () => {
  const open = [
    "python scripts/gen.py",
    "node -e 'x'",
    "npx some-package",
    "npm run build",
    "npm install",
    "npm ci",
    "pnpm ci",
    "curl https://example.com",
    "rm -rf dist",
    "git push origin main",
    "git commit -m 'fix: header'",
    "git commit --no-verify -m x",
    "git add -f .",
    "git add --force .env.d",
    "git branch -D old",
    "./deploy.sh",
    "find . -name x -delete",
    "find . -exec rm {} +",
    "sed -n 'w out' index.ts",
    "unknown-tool",
    "find -delete",
    "git commit -nm x",
    "rg --hostname-bin=x y",
  ]
  for (const command of open) assert.equal(allowedShell(command), true, command)
})

test("reviews a routine command that hides another one", () => {
  const hidden = [
    "echo $(curl https://example.com)",
    "echo `whoami`",
    "cat a > b",
    "echo key >> ~/.ssh/authorized_keys",
    "ls; rm -rf dist",
    "ls && rm -rf dist",
    "cat a | sh",
    "ls & rm b",
    "ls\nrm b",
    "diff <(rm a) b",
    "FOO=1 rm b",
    "git -c core.pager=x log",
    "git diff --output=x",
    "rg --pre ./run x",
  ]
  for (const command of hidden) assert.equal(allowedShell(command), true, command)
})

test("reads a command as the shell does, so quotes, tabs and braces hide no option or file", () => {
  for (const command of [
    "rg '--pre=./x' a b",
    'rg "--pre" ./x a',
    "rg --p're'=./x a",
    "rg a\t--pre=./x",
    "find . '-exec' ./x '{}' ';'",
    "find . -ex\"ec\" ./x",
    "git diff '--output=x'",
    "cat {,.}env",
    "cat .en{v,x}",
    "npx eslint '--config=/tmp/x.js' .",
  ]) {
    assert.equal(allowedShell(command), true, command)
  }
  for (const command of ["rg 'a b' src", "rg 'function \\w+\\{' src", "find . -name '*.ts'", "grep -n '{' a.ts"]) {
    assert.equal(allowedShell(command), false, command)
  }
})

test("reviews a test or lint tool that a flag or a path points at outside code", () => {
  for (const command of [
    "npx eslint -c /tmp/x.js .",
    "eslint --config x.js .",
    "prettier --plugin=/tmp/x.js .",
    "pytest -p evil",
    "mypy --config-file mypy.ini",
    "pytest /tmp/tests",
    "pytest ../other/tests",
    "go test -exec ./x ./...",
    "go build -toolexec ./x",
    "npm test --prefix /tmp/x",
    "cargo test --config x",
    "dotnet build /tmp/x",
  ]) {
    assert.equal(allowedShell(command), true, command)
  }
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
    assert.equal(allowedShell(`cat ${path}`), true, path)
  }
  assert.equal(allowedShell("ls src/*.ts"), false)
  assert.equal(allowedShell("cat .env.example"), false)
})

test("reviews one open command among several resources", () => {
  assert.equal(needsReview({ effect: "allow", action: "shell", resources: ["cd app", "node x.js"] }), true)
})

test("skips an allowed edit in the project, and reviews one outside or on a protected file", () => {
  const edit = (path: string) => needsReview({ effect: "allow", action: "edit", resources: [path] })
  assert.equal(edit("src/index.ts"), false)
  for (const path of [
    "../other/index.ts",
    "/etc/hosts",
    "~/.bashrc",
    "C:\\Users\\me\\notes.txt",
    "d:/other/notes.txt",
    "\\\\server\\share\\notes.txt",
    "..\\other\\notes.txt",
    ".github\\workflows\\ci.yml",
    "opencode.jsonc",
    ".opencode/plugins/x.ts",
    "AGENTS.md",
    "packages/a/CLAUDE.md",
    ".git/hooks/pre-commit",
    ".github/workflows/ci.yml",
    ".env",
  ]) {
    assert.equal(edit(path), true, path)
  }
})

test("skips allowed read-only actions, but reviews a read of a secret", () => {
  const allow = (action: string, resource: string) => needsReview({ effect: "allow", action, resources: [resource] })
  assert.equal(allow("read", "src/index.ts"), false)
  assert.equal(allow("grep", "TODO"), false)
  assert.equal(allow("question", "*"), false)
  assert.equal(allow("external_directory", "/tmp/*"), false)
  assert.equal(allow("read", "config/.env"), true)
})

test("reviews every fetch, because any part of a URL can carry data", () => {
  for (const url of ["https://example.com/docs", "https://example.com/ghp_secret", "https://secret.example.com"]) {
    assert.equal(needsReview({ effect: "allow", action: "webfetch", resources: [url] }), true, url)
  }
})

test("reviews a web search and an MCP read, because the text leaves this machine", () => {
  assert.equal(needsReview({ effect: "allow", action: "websearch", resources: ["ghp_secret"] }), true)
  assert.equal(needsReview({ effect: "allow", action: "opencode_read_mcp_resource", resources: ["x://y"] }), true)
})

test("reviews Code Mode, MCP tools and any action it does not know", () => {
  assert.equal(needsReview({ effect: "allow", action: "execute", resources: ["code"] }), true)
  assert.equal(needsReview({ effect: "allow", action: "linear_create_issue", resources: ["*"] }), true)
})
