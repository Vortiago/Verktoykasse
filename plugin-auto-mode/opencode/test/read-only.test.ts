import assert from "node:assert/strict"
import { test } from "node:test"
import { isReadOnlyCommand } from "../read-only.ts"

const areReadOnly = (commands: readonly string[], expected: boolean) => {
  for (const command of commands) assert.equal(isReadOnlyCommand(command), expected, command)
}

test("knows the read-only commands of Codex and Claude Code", () => {
  areReadOnly(
    [
      "ls -la",
      "cat src/index.ts",
      "cd packages/app",
      "wc -l a.ts",
      "diff a.ts b.ts",
      "du -sh .",
      "whoami",
      "base64 a.png",
      "find . -name '*.ts'",
      "rg 'function \\w+\\{' src 2>/dev/null",
      "sed -n 1,20p index.ts",
      "git status --short",
      "git --no-pager log --oneline -5",
      "git diff HEAD~1 2>&1",
      "git show HEAD:a.ts",
      "git branch -a",
    ],
    true,
  )
})

test("does not know a command that runs code or changes something", () => {
  areReadOnly(
    [
      "npm test",
      "tsc --noEmit",
      "mkdir a",
      "uniq a b",
      "sudo ls",
      "env ls",
      "./ls",
      "curl https://example.com",
      "git add .",
      "git fetch",
      "git push",
      "git branch new",
      "git branch -D old",
      "",
    ],
    false,
  )
})

test("does not trust an option that runs a program or writes a file", () => {
  areReadOnly(
    [
      "find . -delete",
      "find . -exec rm {} +",
      "find . '-exec' ./x ';'",
      "rg --pre ./run x",
      "rg '--pre=./x' a",
      "rg --p're'=./x a",
      "rg a\t--pre=./x",
      "rg --hostname-bin=x y",
      "rg -uz x",
      "base64 -o out a",
      "sed -n 'w out' index.ts",
      "sed -n 1p -i",
      "sed -i s/a/b/ x",
      "git diff --output=x",
      "git diff '--output=x'",
      "git log --ext-diff",
      "git -c core.pager=x log",
      "git -C ../other status",
      "git -p log",
    ],
    false,
  )
})

test("does not trust a command that hides another one", () => {
  areReadOnly(
    [
      "echo $(curl https://example.com)",
      "echo `whoami`",
      "cat a > b",
      "cat a > /dev/nullx",
      "ls; rm -rf dist",
      "ls && rm -rf dist",
      "cat a | sh",
      "ls & rm b",
      "ls\nrm b",
      "diff <(rm a) b",
      "FOO=1 rm b",
      "cat {,.}env",
    ],
    false,
  )
})
