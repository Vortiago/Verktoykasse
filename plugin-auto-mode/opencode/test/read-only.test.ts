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
      "rg -a . --in=-",
      "rg -a . --in0=-",
      "rg --in=/tmp/paths x",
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

test("knows common read-only programs and print-only sed ranges", () => {
  areReadOnly(
    [
      "cut -d: -f1 /etc/passwd",
      "sort -n numbers.txt",
      "sort src/names.txt",
      "tr a-z A-Z",
      "nl -ba index.ts",
      "readlink -f bin/node",
      "df -h /tmp",
      "free -m",
      "date -u +%H:%M:%S",
      "sha256sum a.txt",
      "md5sum a.txt",
      "command -v git",
      "sed -n '1,20p;30,40p' index.ts",
      "sed -n -e '1,20p' -e '30,40p' index.ts",
      "sed -n -e 1p index.ts",
    ],
    true,
  )
})

test("does not trust a writing or executing option of the new read programs", () => {
  areReadOnly(
    [
      "sort -o out a",
      "sort -ro out a",
      "sort --output=out a",
      "sort --compress-program=sh a",
      "sort --files0-from=-",
      "sort --files0 a",
      "sha256sum --check sums",
      "sha256sum -c sums",
      "md5sum --check sums",
      "date -s '2020-01-01'",
      "date -us '2020-01-01'",
      "date --set='2020-01-01'",
      "sed -n '1p;w out' index.ts",
      "sed -n '1p;e date' index.ts",
      "sed -n -f script.sed index.ts",
      "sed -n -e index.ts",
      "sed -n 1p -i",
      "jq -n env",
      "jq -n '$ENV'",
      "ps eww -p 1",
    ],
    false,
  )
})

test("allows a simple pipeline of read-only commands", () => {
  areReadOnly(
    [
      "cat a | head -20",
      "cat a | grep b | wc -l",
      "rg -n 'x|y' src | head -20",
      "rg -n x src 2>/dev/null | head -20",
      "cut -d, -f2 data.csv | sort | wc -l",
      "printf a | cat",
    ],
    true,
  )
})

test("does not trust a pipeline with a writer, a runner, a redirect or a chain", () => {
  areReadOnly(
    [
      "cat a | sh",
      "cat a | xargs rm",
      "cat a | rm -f b",
      "cat a | sort -o out",
      "cat a | tee out",
      "cat a |& head",
      "cat a || head",
      "cat a || rm b",
      "| head",
      "cat a |",
      "cat a > b | head",
      "cat a $(rm b) | head",
    ],
    false,
  )
})

test("allows globs with a literal prefix and rejects a bare glob for the other read programs", () => {
  areReadOnly(
    [
      "ls *.ts",
      "cat src/*.ts | head",
      "rg -n foo src/*.ts",
      "sort src/*.ts",
      "sed -n '1,20p' src/*.ts",
      "find . -name '*.ts'",
    ],
    true,
  )
  areReadOnly(
    [
      "rg -n foo *.ts",
      "rg -n foo -*.ts",
      "sort *.ts",
      "sed -n 1p *.ts",
    ],
    false,
  )
})

test("allows only display forms of date, not the clock-setting operand", () => {
  areReadOnly(
    [
      "date",
      "date -u +%s",
      "date -d '2020-01-01' +%s",
      "date --date=@0",
      "date -r a.txt",
      "date -Iseconds",
      "date -R",
    ],
    true,
  )
  areReadOnly(
    [
      "date 010112002026",
      "date -u 010112002026",
      "date +%s 010112002026",
      "date --set 2020",
      "date --set=2020",
      "date -s 2020",
      "date -us 2020",
      "date --date",
      "date --iso-8601 seconds",
      "date --",
    ],
    false,
  )
})

test("checks glob safety per pipeline stage", () => {
  areReadOnly(
    [
      "ls *.ts | sort",
      "cat src/*.ts | sed -n 1p",
      "ls *.ts | rg -n foo src/*.ts",
    ],
    true,
  )
  areReadOnly(
    [
      "ls *.ts | rg -n foo *.ts",
      "ls *.ts | sort -o out",
      "rg -n foo *.ts | head",
    ],
    false,
  )
})
