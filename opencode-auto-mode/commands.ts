// Splits a shell command into its simple commands, and follows the folder each one runs in.
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export interface SimpleCommand {
  /** Relative to where the whole command starts, unless the command names an absolute folder. */
  folder: string
  /** Every word, with a wrapper such as `sudo` in front. */
  words: string[]
  program: string
  args: string[]
}

export const SHELLS = new Set(["bash", "sh", "zsh", "fish", "source", "."])
export const SHELL_INLINE_CODE = /^-[a-z]*c$/

const WRAPPERS = new Set([
  ...["env", "sudo", "nohup", "time", "timeout", "nice", "exec", "command", "builtin"],
  ...["npx", "bunx", "uv", "poetry", "run"],
  ...["then", "do", "else", "{", "!"],
])

/** `.venv/bin/python3.12` and `Python3.exe` both use Python's option rules. */
export function programName(word = ""): string {
  const name = (word.split(/[\\/]/).at(-1) ?? "").toLowerCase()
  return name.replace(/\.(exe|cmd|bat|com|ps1)$/, "").replace(/\d[\d.]*$/, "")
}

export function commandsIn(command: string, startFolder = ""): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  const outerFolders: string[] = []
  let folder = startFolder
  for (const words of splitCommands(command)) {
    const [program, ...args] = withoutWrappers(words)
    if (!program) continue
    if (program === "(") outerFolders.push(folder)
    if (program === ")") folder = outerFolders.pop() ?? startFolder
    if (program === "cd") folder = within(folder, args[0] ?? "~")
    commands.push({ folder, words, program, args }, ...commandsIn(shellCode(programName(program), args), folder))
  }
  return commands
}

export function within(folder: string, path: string): string {
  return /^[/~]/.test(path) ? path : join(folder, path)
}

export function absolute(path: string, directory: string): string {
  return resolve(directory, path.replace(/^~(?=\/|$)/, homedir()))
}

/** The command text in `bash -c '...'` or `eval '...'`. */
function shellCode(program: string, args: readonly string[]): string {
  if (program === "eval") return args.join(" ")
  if (!SHELLS.has(program)) return ""
  const option = args.findIndex((arg) => SHELL_INLINE_CODE.test(arg))
  return option < 0 ? "" : (args[option + 1] ?? "")
}

function withoutWrappers(words: readonly string[]): string[] {
  let start = 0
  while (start < words.length) {
    const word = words[start] ?? ""
    const isDuration = /^\d+[smh]?$/.test(word)
    // A wrapper can have options of its own, such as `sudo -E`.
    if (!WRAPPERS.has(word) && !/^(\w+=|-)/.test(word) && !isDuration) break
    start += 1
  }
  return words.slice(start)
}

/**
 * The words of each simple command. Quotes are removed, and a separator inside quotes does not split.
 * A bracket of a subshell comes back as a command of its own.
 */
function splitCommands(command: string): string[][] {
  const commands: string[][] = [[]]
  for (const [text] of command.matchAll(/[()]|[;&|\n]+|(?:'[^']*'|"[^"]*"|[^\s'";&|()])+/g)) {
    if (/^[()]$/.test(text)) commands.push([text], [])
    else if (/^[;&|\n]+$/.test(text)) commands.push([])
    else commands.at(-1)?.push(text.replace(/'([^']*)'|"([^"]*)"/g, "$1$2"))
  }
  return commands.filter((words) => words.length > 0)
}
