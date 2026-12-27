// Resolve the paths that Build names without walking the directories below a home session.
import { lstat, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { inside } from "./permissions.ts"

export type Target = { root: string, path?: string, from?: string }
type InputPath = { name: string, from?: string, isDirectory?: boolean }

function absolute(directory: string, name: string) {
  return resolve(directory, name.startsWith("~/") ? join(homedir(), name.slice(2)) : name)
}

function shellDirectory(directory: string, command: unknown, workdir: unknown) {
  const start = typeof workdir === "string" ? absolute(directory, workdir) : directory
  if (typeof command !== "string") return start
  // Only a literal leading cd is unambiguous without interpreting the shell.
  const cd = /^\s*cd\s+(?:--\s+)?(?:'([^']+)'|"([^"$`\\]+)"|([^\s'"$`\\;&|()]+))\s*(?:&&|;|\n)/.exec(command)
  return cd ? absolute(start, cd[1] ?? cd[2] ?? cd[3]) : start
}

function inputPaths(directory: string, tool: string, input: unknown): InputPath[] {
  const { path, workdir, command, patchText } = (input ?? {}) as Record<string, unknown>
  if (tool === "shell") return [{ name: shellDirectory(directory, command, workdir), isDirectory: true }]
  if (tool === "edit" || tool === "write") return typeof path === "string" ? [{ name: path }] : []
  if (tool !== "patch" || typeof patchText !== "string") return []
  const paths: InputPath[] = []
  for (const match of patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)(?:\r?\n\*\*\* Move to: (.+))?/gm)) {
    const name = match[1].trim()
    paths.push(match[2] ? { name: match[2].trim(), from: name } : { name })
  }
  return paths
}

async function gitMarker(folder: string) {
  try {
    return await lstat(join(folder, ".git"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return undefined
  }
}

async function worktree(directory: string, { name, from, isDirectory }: InputPath): Promise<Target | undefined> {
  const target = absolute(directory, name)
  let folder = isDirectory ? target : dirname(target)
  while (folder !== dirname(folder)) {
    const marker = await gitMarker(folder)
    if (marker) {
      if (!marker.isFile() && !marker.isDirectory()) return
      const root = await realpath(folder)
      const local = (file: string) => relative(folder, file).split(sep).join("/")
      const path = local(target)
      if (!inside(directory, join(root, path))) return
      if (isDirectory) return { root }
      return { root, path, from: from && local(absolute(directory, from)) }
    }
    folder = dirname(folder)
  }
}

export async function targetsFor(directory: string, tool: string, input: unknown) {
  const root = await realpath(directory)
  const paths = inputPaths(root, tool, input)
  const targets = await Promise.all(paths.map(path => worktree(root, path)))
  return targets.filter(target => target !== undefined)
}
