// Finds the real files a read, a search, an edit or a shell command reaches. A link, a `cd` or a
// search of a whole folder can reach a secret file that the call does not name.
import { glob, readdir, readFile, readlink, realpath, stat } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { absolute, commandsIn, type SimpleCommand } from "./commands.ts"
import { filesInPatch } from "./git-files.ts"
import { isSecretPath } from "./secrets.ts"

interface Search {
  pattern?: string
  include?: string
  skipsHiddenFiles?: boolean
  followsLinks?: boolean
}

// A search of more files than this counts as unknown, so that no search holds the call for long.
const MAX_FILES = 50_000
const MAX_LINKS = 40
const SKIPPED_FOLDERS = new Set(["node_modules", ".git"])
const FOLDER_READERS = /^([ef]?grep|diff|rg)$/
const RECURSIVE_OPTION = /^(-[a-zA-Z]*[rR][a-zA-Z]*|--(dereference-)?recursive)$/
const RG_HIDDEN_OPTION = /^(-[a-zA-Z.]*[u.]|--hidden|--no-ignore)/
const FOLLOW_OPTION = /^(-[a-zA-Z]*[RL][a-zA-Z]*|--dereference-recursive|--follow)$/
const GLOB_CHARACTER = /[*?[{]/
const PLAIN_PATTERN = /^[\w\s|-]+$/
const EXTENSION_FILTER = /^[*/]*\*\.(?:(\w+)|\{([\w,]+)\})$/

/** Paths in the project are relative. Null when the targets cannot be known. */
export async function targetsOf(
  { action, resources }: { action: string; resources: readonly string[] },
  input: unknown,
  directory: string,
): Promise<string[] | null> {
  const found = await absoluteTargets(action, resources, input, directory).catch(() => null)
  if (!found) return null
  const root = await realPathOf(directory)
  return [...new Set(found.map((path) => shownPath(path, root)))]
}

async function absoluteTargets(
  action: string,
  resources: readonly string[],
  input: unknown,
  directory: string,
): Promise<string[] | null> {
  if (action === "read" || action === "edit") {
    return Promise.all(resources.map((path) => realPathOf(absolute(path, directory))))
  }
  if (action !== "grep" && action !== "shell") return []
  if (!input) return null
  const { path, pattern, include, command, workdir } = input as Record<string, string | undefined>
  if (action === "grep") {
    const target = await realPathOf(absolute(path ?? ".", directory))
    return [target, ...(await secretFilesIn(target, { pattern, include }))]
  }
  if (!command) return null
  const start = absolute(workdir ?? ".", directory)
  return (await Promise.all(commandsIn(command).map((simple) => shellTargets(simple, start)))).flat()
}

async function shellTargets({ folder, program, args }: SimpleCommand, start: string): Promise<string[]> {
  const runsIn = absolute(folder, start)
  // The parts too, because a path can follow a sign, as in `--file=.env` and `HEAD:.env`.
  const names = new Set(args.flatMap((arg) => [arg, ...arg.split(/[=:]/)]).filter(Boolean))
  const targets: string[] = []
  for (const name of names) {
    const paths = GLOB_CHARACTER.test(name) ? await matches(name, runsIn) : [absolute(name, runsIn)]
    for (const path of paths) targets.push(await realPathOf(path))
  }
  if (program === "git") return [...targets, ...(await filesInPatch(args, runsIn))]
  const readsFolders = FOLDER_READERS.test(program) && (program === "rg" || args.some((arg) => RECURSIVE_OPTION.test(arg)))
  if (!readsFolders) return targets

  const named = await Promise.all(targets.map(async (path) => ((await isFolder(path)) ? [path] : [])))
  const folders = named.flat().length > 0 ? named.flat() : [await realPathOf(runsIn)]
  const search = {
    skipsHiddenFiles: program === "rg" && !args.some((arg) => RG_HIDDEN_OPTION.test(arg)),
    followsLinks: program === "diff" || args.some((arg) => FOLLOW_OPTION.test(arg)),
  }
  const secrets = await Promise.all(folders.map((path) => secretFilesIn(path, search)))
  return [...targets, ...secrets.flat()]
}

/** The files a shell pattern names. As in a shell, `*` does not match a hidden file. */
async function matches(pattern: string, folder: string): Promise<string[]> {
  const found: string[] = []
  for await (const path of glob(pattern, { cwd: folder })) {
    if (basename(path).startsWith(".") && !/(^|\/)\./.test(pattern)) continue
    if (found.push(absolute(path, folder)) > MAX_FILES) throw new Error("too many files")
  }
  return found
}

/** The secret files whose lines a search of this folder can return. */
async function secretFilesIn(folder: string, search: Search): Promise<string[]> {
  if (!(await isFolder(folder))) return []
  const secrets: string[] = []
  // A set, because links can form a loop.
  const folders = new Set([folder])
  let count = 0
  for (const current of folders) {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      if ((count += 1) > MAX_FILES) throw new Error("too many files")
      if (search.skipsHiddenFiles && entry.name.startsWith(".")) continue
      const isLink = entry.isSymbolicLink()
      if (isLink && !search.followsLinks) continue
      const path = isLink ? await realPathOf(join(current, entry.name)) : join(current, entry.name)
      if (entry.isDirectory() || (isLink && (await isFolder(path)))) {
        if (!SKIPPED_FOLDERS.has(entry.name)) folders.add(path)
      } else if ((entry.isFile() || isLink) && isSecretPath(path) && (await canReturn(path, search))) {
        secrets.push(path)
      }
    }
  }
  return secrets
}

/** Does not run the pattern: a hostile one could keep the process busy for ever. */
async function canReturn(path: string, { pattern, include }: Search): Promise<boolean> {
  const [, extension, extensions] = EXTENSION_FILTER.exec(include ?? "") ?? []
  const wanted = extension ? [extension] : extensions?.split(",")
  if (wanted && !wanted.includes(extname(path).slice(1))) return false
  if (!pattern || !PLAIN_PATTERN.test(pattern)) return true
  if ((await stat(path)).size > 1_000_000) return true
  const text = (await readFile(path, "utf8")).toLowerCase()
  return pattern.toLowerCase().split("|").some((word) => text.includes(word))
}

async function isFolder(path: string): Promise<boolean> {
  return stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  )
}

/** Also for a file that does not exist yet, because a write through a link creates its target. */
async function realPathOf(path: string, linksLeft = MAX_LINKS): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    const parent = dirname(path)
    if (parent === path || linksLeft === 0) return path
    const link = await readlink(path).catch(() => undefined)
    if (link !== undefined) return realPathOf(resolve(parent, link), linksLeft - 1)
    return join(await realPathOf(parent, linksLeft), basename(path))
  }
}

function shownPath(path: string, root: string): string {
  const inside = relative(root, path)
  if (inside === "") return "."
  const isOutside = inside.split(sep)[0] === ".." || isAbsolute(inside)
  return (isOutside ? path : inside).split(sep).join("/")
}
