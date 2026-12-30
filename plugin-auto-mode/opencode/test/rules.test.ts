import assert from "node:assert/strict"
import { test } from "node:test"
import { ruleFor, runsAnything, type Rule } from "../rules.ts"

test("the last matching rule wins, and a final wildcard also matches no arguments", () => {
  const rules: Rule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "shell", resource: "git push *", effect: "ask" },
    { action: "shell", resource: "git push --dry-run*", effect: "allow" },
  ]
  assert.equal(ruleFor("shell", "git push origin", rules), rules[1])
  assert.equal(ruleFor("shell", "git push", rules), rules[1])
  assert.equal(ruleFor("shell", "git push --dry-run", rules), rules[2])
  assert.equal(ruleFor("shell", "git pushx", rules), rules[0])
  assert.equal(ruleFor("edit", "a.ts", rules.slice(1)), undefined)
})

test("a pattern that leaves the program or its code open can run anything", () => {
  for (const pattern of [
    "*",
    "* --version",
    "p*",
    "python*",
    "python3 *",
    "python -c *",
    "/usr/bin/python3.12 *",
    ".venv/bin/*",
    "$HOME/bin/*",
    "node *",
    "bash -c *",
    "npx *",
    "make *",
    "npm *",
    "npm run *",
    "npm r*",
    "pnpm exec *",
    "uv run *",
    "bun run *",
    "sudo *",
    "timeout 5 *",
    "env CI=1 python *",
    "curl*",
    "wget *",
  ]) {
    assert.equal(runsAnything(pattern), true, pattern)
  }
})

test("a pattern that names what runs is specific", () => {
  for (const pattern of [
    "npm test",
    "npm test*",
    "npm run build",
    "npm run test:*",
    "git status*",
    "ls*",
    "cargo test*",
    "go build*",
    "dotnet test*",
    "pytest*",
    ".venv/bin/pytest *",
    "python scripts/gen.py *",
    "python -m pytest *",
    "ruff*",
    "timeout 5 npm test*",
  ]) {
    assert.equal(runsAnything(pattern), false, pattern)
  }
})
