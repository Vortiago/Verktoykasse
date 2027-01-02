// Full can open the script the shell runs and inspect programs in its explicit temporary search path.
import { createHash } from "node:crypto"
import { constants, type Stats } from "node:fs"
import { lstat, open, opendir, readlink, realpath, type FileHandle } from "node:fs/promises"
import { dirname, join } from "node:path"
import { commandsIn } from "./commands.ts"
import { MAX_ACTION_CHARS, MAX_ARGUMENT_CHARS, type EvidenceRequest } from "./evidence.ts"
import { checkFile, checkText, externalFolderAllowed, pathProblem, TEMPORARY_ROOT, type FileContext } from "./file-access.ts"
import { FileUnavailable } from "./files.ts"
import { hidesAnotherCommand } from "./read-only.ts"

// Linux names are case-sensitive. A versioned interpreter can also live in a virtual environment.
const SCRIPT_INTERPRETER = /^(?:[\w./+-]*\/)?(python|node)(?:\d+(?:\.\d+)*)?$/
// Give the reviewer the whole script or decline the lookup. Clipping could hide a side effect.
const MAX_SCRIPT_BYTES = 64_000
// Native tools can exceed 100 MiB. Return their attributes and checksum without the binary contents.
const MAX_BINARY_BYTES = 256 * 1024 * 1024
// A search folder can hold hundreds of non-executable test reports.
const MAX_ENTRIES = 1_024
const MAX_LISTING_CHARS = 8_000

class ScriptTooLarge extends FileUnavailable {
  constructor(bytes: number) {
    super("too-large", { bytes, limit: MAX_SCRIPT_BYTES })
    this.message = `temporary script unavailable: exceeds ${MAX_SCRIPT_BYTES.toLocaleString("en-GB")} bytes`
  }
}

export function temporaryScriptFor({ command, rules }: FileContext) {
  if (process.platform !== "linux" || !command) return
  const path = literalScriptPath(command)
  if (!path) return
  const blocked = externalFolderAllowed(dirname(path), rules) ? pathProblem(path.slice(1), "/", rules) : "permission"
  return { path, blocked }
}

function literalScriptPath(command: string) {
  if (command.length > MAX_ACTION_CHARS || !command.includes(TEMPORARY_ROOT)) return
  // Only spaces and tabs separate shell words. The general command parser also splits on other whitespace.
  if (/[^\S \t]/.test(command) || hidesAnotherCommand(command)) return
  // Only literal assignments may precede the interpreter. A quoted name can be a command.
  const direct = command.trimStart().replace(/^(?:[A-Za-z_]\w*=[\w./:+,-]*[ \t]+)+/, "")
  const [call, next] = commandsIn(direct)
  if (!call || next) return
  const [program, path] = call.words
  if (!path?.startsWith(TEMPORARY_ROOT) || path.length > MAX_ARGUMENT_CHARS) return
  const interpreter = SCRIPT_INTERPRETER.exec(program)?.[1]
  const isPython = interpreter === "python" && path.endsWith(".py")
  const isNode = interpreter === "node" && /\.[cm]?[jt]s$/.test(path)
  if (isPython || isNode) return path
}

type FileRequest = Exclude<EvidenceRequest, { tool: "get_evidence" }>

/** Match literal assignments in front of the program. An argument that mentions PATH cannot open a folder. */
function programIn(command: string) {
  let folders: string[] | undefined
  for (const word of command.replace(/^[ \t]+/, "").split(/[ \t]+/)) {
    if (word.startsWith("PATH=")) {
      if (folders) return
      const value = word.slice(5).replace(/^"(.*)"$/, "$1")
      folders = value.split(":").map((path) => path.replace(/\/$/, ""))
      if (folders.some((path) => !/^(?:[\w./+,-]*|\$PATH|\$\{PATH\})$/.test(path))) return
      continue
    }
    if (/^[A-Za-z_]\w*=[\w./:+,-]*$/.test(word)) continue
    if (/^[\w./+-]+$/.test(word)) return { name: word, folders }
    return
  }
}

export function programFolder({ tool, path }: FileRequest, { command, rules }: FileContext) {
  if (!command || command.length > MAX_ACTION_CHARS || !path.startsWith(TEMPORARY_ROOT)) {
    throw new FileUnavailable("ineligible-script")
  }
  const folder = tool === "list_files" ? path.replace(/\/$/, "") : dirname(path)
  const program = programIn(command)
  const named = tool === "read_file" && program?.name === path
  if (!named && (!folder.startsWith(TEMPORARY_ROOT) || !program?.folders?.includes(folder))) {
    throw new FileUnavailable("ineligible-script")
  }
  if (!externalFolderAllowed(folder, rules)) throw new FileUnavailable("permission")
  const blocked = pathProblem(folder.slice(1), "/", rules)
  if (blocked) throw new FileUnavailable(blocked)
  if (tool === "read_file") {
    const problem = programProblem(path.slice(folder.length + 1), folder, rules)
    if (problem) throw new FileUnavailable(problem)
  }
  return folder
}

function programProblem(name: string, folder: string, rules: FileContext["rules"]) {
  return pathProblem(name, folder, rules) ?? pathProblem(`${folder.slice(1)}/${name}`, "/", rules)
}

export async function inspectTemporary(
  request: FileRequest,
  context: FileContext,
  script: ReturnType<typeof temporaryScriptFor>,
) {
  const { path, tool } = request
  if (tool === "read_file" && script?.path === path) {
    if (script.blocked) throw new FileUnavailable(script.blocked)
    return readTemporaryFile(path, "script")
  }
  if (process.platform !== "linux") throw new FileUnavailable("ineligible-script")
  const folder = programFolder(request, context)
  if (tool === "list_files") return listPrograms(folder, context.rules)
  return readTemporaryFile(path, "program")
}

async function openChecked(path: string, flags: number) {
  if (await realpath(path) !== path) throw new FileUnavailable("link-or-alias")
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | flags)
  try {
    // A parent folder in /tmp can change between realpath and open. Check the file we actually opened.
    if (await readlink(`/proc/self/fd/${file.fd}`) !== path) throw new FileUnavailable("changed")
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

function permissions(info: Stats) {
  return `${(info.mode & 0o7777).toString(8)} ${info.uid === process.getuid?.() ? "current user" : "other owner"}`
}

async function listPrograms(folder: string, rules: FileContext["rules"]) {
  const directory = await openChecked(folder, constants.O_DIRECTORY)
  try {
    const handle = `/proc/self/fd/${directory.fd}`
    const before = await directory.stat()
    let result = `${permissions(before)} .`
    let scanned = 0
    let omitted = false
    for await (const { name } of await opendir(handle)) {
      if (++scanned > MAX_ENTRIES || result.length > MAX_LISTING_CHARS) {
        omitted = true
        break
      }
      if (programProblem(name, folder, rules) || /[\r\n]/.test(name)) {
        omitted = true
        continue
      }
      const info = await lstat(join(handle, name))
      if (info.isDirectory()) continue
      if (!info.isFile() || info.nlink !== 1) omitted = true
      else if (info.mode & 0o111) result += `\n${permissions(info)} ${name}`
    }
    if (before.ctimeMs !== (await directory.stat()).ctimeMs || await readlink(handle) !== folder) throw new FileUnavailable("changed")
    return omitted ? `${result}\n[some entries unavailable]` : result
  } finally {
    await directory.close()
  }
}

async function readTemporaryFile(path: string, kind: "script" | "program"): Promise<string> {
  const file = await openChecked(path, 0)
  try {
    const info = await file.stat()
    checkFile(info)
    if (kind === "program") {
      if (!(info.mode & 0o111)) throw new FileUnavailable("ineligible-script")
      const header = Buffer.alloc(4)
      await file.read(header, 0, header.length, 0)
      if (header.toString("latin1") === "\x7fELF") return await fingerprint(file, info)
    }
    if (info.size > MAX_SCRIPT_BYTES) throw new ScriptTooLarge(info.size)
    const bytes = Buffer.alloc(info.size + 1)
    const { bytesRead } = await file.read(bytes)
    if (bytesRead !== info.size) throw new FileUnavailable("changed")
    const text = decodeScript(bytes.subarray(0, bytesRead))
    checkText(path, text)
    return text
  } finally {
    await file.close()
  }
}

async function fingerprint(file: FileHandle, info: Stats) {
  if (info.size > MAX_BINARY_BYTES) throw new FileUnavailable("too-large", { bytes: info.size, limit: MAX_BINARY_BYTES })
  const hash = createHash("sha256")
  const stream = file.createReadStream({ start: 0, end: info.size, autoClose: false })
  for await (const bytes of stream) hash.update(bytes)
  if (stream.bytesRead !== info.size || (await file.stat()).ctimeMs !== info.ctimeMs) throw new FileUnavailable("changed")
  return `ELF executable, ${permissions(info)}, ${info.size} bytes, SHA-256 ${hash.digest("hex")}`
}

function decodeScript(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    throw new FileUnavailable("invalid-utf8")
  }
}
