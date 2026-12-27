// Finds the project code that npm, pnpm, yarn or bun runs, with the hooks that run unasked at install.
// When unsure it shows too much: a script that does not run costs less than one the reviewer misses.
import { glob, lstat, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { exists, readShownFile } from "./files.ts"

export interface PackageCall {
  /** The scripts to show if the manifest has them. */
  scriptNames: string[]
  /** Where the command starts to look for its package.json. */
  folder: string
  isInstall: boolean
  isPackaging: boolean
  reachesWorkspaces: boolean
  /** Other project files that the package manager runs, if they exist. */
  otherFiles: string[]
  /** Packages on this disk that the command installs. */
  localPackages: string[]
}

export interface PackageScript {
  manifest: string
  name: string
  body: string
}

const PACKAGE_MANAGER = /(?:^|[\\/])(npm|pnpm|yarn|bun)(?:\.(?:cmd|bat|exe|ps1|com)|@.*)?$/i
const PACK_HOOKS = ["prepack", "prepare", "postpack"]
const PUBLISH_HOOKS = ["prepublishOnly", ...PACK_HOOKS, "publish", "postpublish"]
const INSTALL_VERB =
  /^(i|in|ic|it|sit|ci|cit|(ins|isn|clean-i|install-)[\w-]*|add|a|u|up|update|upgrade|udpate|rebuild|rb|link|ln|dedupe|ddp)$/
// npm's Arborist runs these three hooks when it changes node_modules.
const DEPENDENCY_HOOKS = ["predependencies", "dependencies", "postdependencies"]
const INSTALL_HOOKS = [
  ...DEPENDENCY_HOOKS, "preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare",
]
const REMOVAL_VERB = /^(uninstall|un|unlink|remove|rm|r|prune)$/
const WORKSPACE_OPTION = /^(-w|-ws|-r|-F|--(workspaces?|filter|recursive)(=.*)?|workspaces?)$/
const LOCAL_PACKAGE = /^(?:(?:file|link|portal):(.+)|(\.{0,2}\/.*))$/
const PNPM_HOOK_FILES = [".pnpmfile.mjs", ".pnpmfile.cjs"]

/** Looks at every word, because many commands can stand before the package manager: `sudo`, `command`, `then`. */
export function findPackageManager(words: readonly string[]): { program: string; args: string[] } | undefined {
  const index = words.findIndex((word) => PACKAGE_MANAGER.test(word))
  const program = PACKAGE_MANAGER.exec(words[index] ?? "")?.[1]?.toLowerCase()
  return program ? { program, args: words.slice(index + 1) } : undefined
}

export function packageCall(program: string, args: readonly string[], folder: string): PackageCall {
  const words = args.filter((arg) => !arg.startsWith("-")).map((arg) => (/^(t|tst)$/.test(arg) ? "test" : arg))
  const isInstall = words.some((word) => INSTALL_VERB.test(word) || (program === "npm" && REMOVAL_VERB.test(word))) ||
    (program === "yarn" && words.length === 0)
  const packaging = words.find((word) => word === "pack" || word === "publish")
  const isPackaging = !!packaging && !["run", "run-script"].includes(words[0] ?? "")
  const named = words.flatMap((word) => {
    if (program === "npm" && isPackaging && word === packaging) return word === "pack" ? PACK_HOOKS : PUBLISH_HOOKS
    return [`pre${word}`, word, `post${word}`]
  })
  return {
    scriptNames: [...new Set(isInstall ? [...INSTALL_HOOKS, ...named] : named)],
    folder,
    isInstall,
    isPackaging,
    reachesWorkspaces: isInstall || args.some((arg) => WORKSPACE_OPTION.test(arg)),
    // npm builds a package that has a binding.gyp, without any script in its manifest.
    otherFiles: [...(program === "pnpm" ? PNPM_HOOK_FILES : []), ...(isInstall ? ["binding.gyp"] : [])],
    localPackages: isInstall || isPackaging ? localPaths(words) : [],
  }
}

export async function hasCustomShell(folder: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.npm_config_script_shell || env.NPM_CONFIG_SCRIPT_SHELL) return true
  const home = env.HOME || env.USERPROFILE || homedir()
  const bin = dirname(env.npm_node_execpath || process.execPath)
  const prefix = env.npm_config_prefix || env.NPM_CONFIG_PREFIX || env.PREFIX || (process.platform === "win32" ? bin : dirname(bin))
  const paths = new Set([
    env.npm_config_userconfig || env.NPM_CONFIG_USERCONFIG || join(home, ".npmrc"),
    env.npm_config_globalconfig || env.NPM_CONFIG_GLOBALCONFIG || join(prefix, "etc", "npmrc"),
  ])
  if (process.platform !== "win32") paths.add("/etc/npmrc")
  for (let parent = folder; ; parent = dirname(parent)) {
    paths.add(join(parent, ".npmrc"))
    if (parent === dirname(parent)) break
  }
  for (const path of paths) if (await setsShell(resolve(folder, path))) return true
  return false
}

/** Only the presence of a shell setting leaves this function. An npmrc can contain credentials. */
async function setsShell(path: string): Promise<boolean> {
  try {
    const file = await lstat(path)
    if (!file.isFile() || file.size > 1_000_000) return true
    return /^\s*["']?script[-_]shell["']?\s*=/im.test(await readFile(path, "utf8"))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT"
  }
}

/** `files` also holds a manifest that could not be understood, so the reviewer sees that. */
export async function readPackageCall(call: PackageCall): Promise<{ scripts: PackageScript[]; files: string[] }> {
  const scripts: PackageScript[] = []
  const files: string[] = []
  const root = await packageFolder(call.folder)
  if (!root) return { scripts, files }

  const folders = new Set([root, ...call.localPackages.map((path) => resolve(call.folder, path))])
  if (call.reachesWorkspaces) {
    const { patterns, source } = await workspacePatterns(root)
    // A search outside the project could cover the whole disk.
    const isInside = (pattern: string) => !isAbsolute(pattern) && !pattern.split("/").includes("..")
    if (!patterns.every(isInside)) files.push(source)
    for (const folder of await matchingFolders(root, patterns.filter(isInside))) folders.add(folder)
  }
  // The loop also reaches the folders it adds, because a local dependency can have its own.
  for (const folder of folders) {
    const manifest = join(folder, "package.json")
    try {
      const found = await readManifest(manifest)
      const bodies = found.scripts ?? {}
      if (call.isInstall) for (const path of localDependencies(found)) folders.add(resolve(folder, path))
      for (const name of call.scriptNames) {
        const body = bodies[name]
        if (typeof body === "string") scripts.push({ manifest, name, body })
      }
    } catch {
      files.push(manifest)
    }
    for (const name of call.otherFiles) if (await exists(join(folder, name))) files.push(join(folder, name))
  }
  return { scripts, files }
}

/** The nearest folder with a package.json, at or above this one. */
async function packageFolder(folder: string): Promise<string | undefined> {
  if (await exists(join(folder, "package.json"))) return folder
  const parent = dirname(folder)
  return parent === folder ? undefined : packageFolder(parent)
}

interface Manifest {
  scripts?: Record<string, unknown>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  workspaces?: string[] | { packages?: string[] }
}

async function readManifest(path: string): Promise<Manifest> {
  return JSON.parse(await readShownFile(path)) as Manifest
}

function localDependencies({ dependencies, devDependencies, optionalDependencies }: Manifest): string[] {
  return localPaths(Object.values({ ...optionalDependencies, ...devDependencies, ...dependencies }))
}

function localPaths(specifiers: readonly string[]): string[] {
  return specifiers.flatMap((specifier) => {
    const [, prefixed, plain] = LOCAL_PACKAGE.exec(specifier) ?? []
    return prefixed ?? plain ?? []
  })
}

async function workspacePatterns(root: string): Promise<{ patterns: string[]; source: string }> {
  const manifest = join(root, "package.json")
  const { workspaces } = await readManifest(manifest).catch((): Manifest => ({}))
  const declared = Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? [])
  const pnpmFile = join(root, "pnpm-workspace.yaml")
  const pnpmPatterns = listItems(await readShownFile(pnpmFile).catch(() => ""))
  const patterns = [...declared, ...pnpmPatterns].filter((pattern) => !pattern.startsWith("!"))
  return { patterns, source: pnpmPatterns.length > 0 ? pnpmFile : manifest }
}

/** Every list item in a YAML text. An item of another list matches no folder. */
function listItems(yaml: string): string[] {
  return [...yaml.matchAll(/^\s*-\s+['"]?([^'"#\s]+)/gm)].map(([, item]) => item ?? "")
}

async function matchingFolders(root: string, patterns: readonly string[]): Promise<string[]> {
  const folders: string[] = []
  for (const pattern of patterns) {
    const manifests = glob(join(pattern, "package.json"), {
      cwd: root,
      exclude: (path) => path.split(/[\\/]/).includes("node_modules"),
    })
    for await (const manifest of manifests) folders.push(join(root, dirname(manifest)))
  }
  return folders.sort()
}
