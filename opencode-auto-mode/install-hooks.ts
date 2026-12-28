// Checks npm install hooks using only files the reviewer has requested for this call.
import { posix, sep } from "node:path"
import { commandsIn, programName, within } from "./commands.ts"
import { isClipped, type Finding } from "./evidence.ts"

const INSTALL_HOOKS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "dependencies"]
const NODE_SCRIPT = /\.[cm]?[jt]s$/
const UNCHECKED = "The reviewer could not check all npm install hooks."

interface Manifest {
  scripts?: Record<string, unknown>
  workspaces?: string[] | { packages: string[] }
}

export function installConcern(roots: readonly string[], findings: readonly Finding[]): string | undefined {
  const files = new Map<string, string>()
  for (const { request, result } of findings) {
    if (request.tool !== "read_file" || typeof result !== "string" || isClipped(result)) continue
    files.set(request.path, result)
  }
  const manifests = new Set(roots)
  for (const path of manifests) {
    const manifest = parseManifest(files.get(path))
    if (!manifest) return UNCHECKED
    const folder = posix.dirname(path)
    const { workspaces, scripts } = manifest
    if (workspaces && roots.includes(path)) {
      const paths = workspaceManifests(workspaces, folder)
      if (!paths) return UNCHECKED
      for (const path of paths) manifests.add(path)
    }
    for (const hook of INSTALL_HOOKS) {
      const command = scripts?.[hook]
      if (typeof command !== "string") continue
      const concern = hookConcern(command, folder, files)
      if (concern) return concern
    }
  }
}

function workspaceManifests(workspaces: NonNullable<Manifest["workspaces"]>, folder: string) {
  const names = Array.isArray(workspaces) ? workspaces : workspaces.packages
  if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || /[*?[{]/.test(name))) return
  return names.map((name) => posix.join(folder, name, "package.json"))
}

function parseManifest(text?: string): Manifest | undefined {
  if (!text) return
  try {
    const manifest = JSON.parse(text)
    if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) return manifest
  } catch {
    return undefined // A partial or malformed manifest cannot establish which hooks run.
  }
}

function hookConcern(command: string, folder: string, files: ReadonlyMap<string, string>) {
  const direct = riskyHook(command)
  if (direct) return direct
  for (const call of commandsIn(command, folder)) {
    if (programName(call.program) !== "node") continue
    for (const script of nodeScripts(call.args)) {
      const text = files.get(within(call.folder, script).split(sep).join("/"))
      if (text === undefined) return UNCHECKED
      const concern = riskyHook(text)
      if (concern) return concern
    }
  }
}

/** Node resolves packages and extensionless names itself. Only explicit script paths need a matching file. */
function* nodeScripts(args: readonly string[]) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    const preload = /^(?:-r|--require|--import)(?:=(.*))?$/.exec(arg)
    if (preload) {
      const path = preload[1] ?? args[++index]
      if (path && NODE_SCRIPT.test(path) && /^(?:[.~\\/]|[a-z]:|file:)/i.test(path)) yield path
      continue
    }
    if (arg.startsWith("-")) continue
    if (NODE_SCRIPT.test(arg)) yield arg
    else if (args[index - 1]?.startsWith("-")) continue
    return
  }
}

function riskyHook(text: string) {
  if (/\.npmrc\b/i.test(text) && /\b(?:fetch|https?|curl|wget)\b/i.test(text)) return "An npm install hook may send credentials."
  if (/\b(?:curl|wget)\b[^|\n]*\|\s*(?:\/[\w/-]+\/)?(?:ba|da|z)?sh\b/.test(text)) return "An npm install hook runs downloaded code."
}
