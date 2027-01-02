// Each touched Git worktree has one baseline, even when a session starts above several worktrees.
import { execFile } from "node:child_process"
import { lstat, realpath } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { inside, type Access } from "./permissions.ts"
import type { Change, Lookup } from "./reviewer.ts"
import { targetsFor, type Target } from "./targets.ts"

type Inventory = Record<string, { stamp: string | null, blob: string | null, bytes: number, modified: number }>
type Sources = Record<string, string>
type Changes = Record<string, Change>
type Baseline = { before: Inventory, dirty: Sources, started: number }
type Move = { source: string, paths: string[], isNew: boolean }
type Tree = { root: string, files: Inventory, changes: Changes, moves: Map<string, Move>, permitted: ReturnType<typeof permissionsFor> }
type ReviewedFile = { root: string, stamp: string, display: string, movedThrough?: string[] }
export type RecheckFile = ReviewedFile & { lines: number[] }
export type Evidence = Awaited<ReturnType<ReturnType<typeof trackChanges>["finish"]>>

const ADAPTER = fileURLToPath(new URL("../review/opencode.py", import.meta.url))
// Limit parallel Python processes and the number of permissions checked before a tool can run.
const MAX_WORKTREES = 4
const MAX_BATCH_FILES = 300
const MAX_BATCH_BYTES = 4_000_000
const MAX_MATCHES = 12
const MAX_RESULT_BYTES = 16 * 1024 * 1024
const SNAPSHOT_TIMEOUT_MS = 5_000
const UNAVAILABLE = "unavailable"

function run<T>(root: string, action: string, input: object, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise((accept, reject) => {
    const child = execFile("python3", ["-ESB", "-X", "utf8", ADAPTER, action], {
      cwd: root, signal, timeout: SNAPSHOT_TIMEOUT_MS, maxBuffer: MAX_RESULT_BYTES, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot },
    }, (error, stdout) => {
      if (error) return reject(error)
      try {
        accept(JSON.parse(stdout))
      } catch (error) {
        reject(error)
      }
    })
    child.stdin?.on("error", reject)
    child.stdin?.end(JSON.stringify(input))
  })
}

function batch(files: Inventory, names: string[], include?: (name: string) => boolean) {
  const selected: string[] = []
  let remaining = MAX_BATCH_BYTES
  for (const name of names) {
    if (!Object.hasOwn(files, name) || !files[name].stamp || (include && !include(name))) continue
    remaining -= files[name].bytes
    if (remaining < 0 || selected.length === MAX_BATCH_FILES) return { selected, partial: true }
    selected.push(name)
  }
  return { selected, partial: false }
}

function subset<T>(files: Record<string, T>, names: string[], source = (name: string) => name) {
  return Object.fromEntries(names.map(name => [name, files[source(name)]]))
}

function inventory(root: string, signal: AbortSignal) {
  return run<Inventory>(root, "inventory", {}, signal)
}

async function baseline(root: string, access: Access, signal: AbortSignal, watched?: ReadonlyMap<string, RecheckFile>): Promise<Baseline> {
  const started = Date.now()
  const before = await inventory(root, signal)
  const { selected } = batch(before, Object.keys(before), path =>
    !before[path].blob && (!watched || watched.has(join(root, path))))
  const permitted = await permissionsFor(root, access, watched)(selected, signal)
  const files = subset(before, permitted)
  const dirty = permitted.length ? await run<Sources>(root, "read", { files }, signal) : {}
  return { before, dirty, started }
}

interface Tracked {
  baseline: Promise<Baseline>
  targets?: Set<string>
  moves: Map<string, Move>
  completedTargets: Set<string>[]
  overlaps?: boolean
}

// Trackers register before their first tool and leave at completion or cancellation.
const active = new Map<string, Set<Tracked>>()

function intersects({ path, from }: Target, paths?: Set<string>) {
  return !path || !paths || paths.has(path) || (from !== undefined && paths.has(from))
}

function claim(tree: Tracked, target: Target) {
  const { root, path, from } = target
  const peers = active.get(root) ?? new Set<Tracked>()
  if (path) tree.targets?.add(path)
  else tree.targets = undefined
  if (path && from) {
    tree.targets?.add(from)
    const move = tree.moves.get(from) ?? { source: from, paths: [from], isNew: false }
    move.paths.push(path)
    tree.moves.set(path, move)
  }
  if (tree.completedTargets.some(paths => intersects(target, paths))) tree.overlaps = true
  for (const peer of peers) {
    if (peer !== tree && intersects(target, peer.targets)) peer.overlaps = tree.overlaps = true
  }
  active.set(root, peers.add(tree))
}

async function modifiedAt(path: string) {
  try {
    return Math.floor((await lstat(path)).mtimeMs)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    return undefined
  }
}

async function markNewSource(tree: Tracked, { root, path, from }: Target, { before, started }: Baseline) {
  if (!path || !from || Object.hasOwn(before, from)) return
  const move = tree.moves.get(path)
  const original = join(root, from)
  if (move?.source !== from || !inside(root, original)) return
  // Keep the original path for permission checks even when the file has no baseline.
  const modified = await modifiedAt(original)
  move.isNew = modified !== undefined && modified > started
}

function permissionsFor(root: string, access: Access, watched?: ReadonlyMap<string, RecheckFile>, moves?: Map<string, Move>) {
  return async (paths: string[], signal: AbortSignal, symbol?: string) => {
    if (!moves?.size && !watched) return access(root, paths, signal, symbol)
    const namesFor = (path: string) => moves?.get(path)?.paths ?? watched?.get(join(root, path))?.movedThrough ?? [path]
    const names = [...new Set(paths.flatMap(namesFor))]
    const allowed = new Set(await access(root, names, signal, symbol))
    return paths.filter(path => namesFor(path).every(name => allowed.has(name)))
  }
}

function changedPaths(files: Inventory, tree: Tracked, { before, started }: Baseline) {
  return batch(files, Object.keys(files), name => {
    if (tree.targets && !tree.targets.has(name)) return false
    const move = tree.moves.get(name)
    if (move) return move.isNew || Object.hasOwn(before, move.source)
    // A rename or a change to ignore rules can expose an old file under a new path.
    if (!before[name]) return files[name].modified > started
    return files[name].stamp !== before[name].stamp
  })
}

function corrections(root: string, tree: Tracked, { before }: Baseline, files: Inventory, watched: ReadonlyMap<string, RecheckFile>) {
  const selected: string[] = []
  let partial = false
  for (const [absolute, file] of watched) {
    if (file.root !== root) continue
    const path = relative(root, absolute).split(sep).join("/")
    if (tree.targets && !tree.targets.has(path)) continue
    // A file replaced before the follow-up, moved or no longer readable cannot prove a fix.
    if (before[path]?.stamp !== file.stamp || !files[path]?.stamp || tree.moves.has(path)) partial = true
    else if (files[path].stamp !== file.stamp) selected.push(path)
  }
  return { selected, partial }
}

export function trackChanges(directory: string, access: Access, signal: AbortSignal, watched?: ReadonlyMap<string, RecheckFile>) {
  const trees = new Map<string, Tracked>()
  let partial = false

  function release() {
    for (const [root, tree] of trees) {
      const peers = active.get(root)
      if (!peers?.delete(tree)) continue
      if (!peers.size) active.delete(root)
      // A later shell can widen a peer's scope. Retain only paths, never the completed baseline.
      if (!tree.targets) continue
      for (const peer of peers) peer.completedTargets.push(tree.targets)
    }
  }
  signal.addEventListener("abort", release, { once: true })

  async function track(target: Target) {
    const { root, path, from } = target
    if (watched) {
      if (path && !watched.has(join(root, path)) && !(from && watched.has(join(root, from)))) return
      if (!path && !Array.from(watched.values()).some(file => file.root === root)) return
    }
    let tree = trees.get(root)
    if (!tree) {
      if (trees.size >= MAX_WORKTREES) {
        partial = true
        return
      }
      tree = { baseline: baseline(root, access, signal, watched), targets: new Set(), moves: new Map(), completedTargets: [] }
      trees.set(root, tree)
    }
    claim(tree, target)
    await markNewSource(tree, target, await tree.baseline)
    return !!target.path
  }

  async function before(tool: string, input: unknown) {
    const targets = await targetsFor(directory, tool, input)
    signal.throwIfAborted()
    const edits = await Promise.all(targets.map(track))
    return edits.some(Boolean)
  }

  async function compare(root: string, tree: Tracked): Promise<Tree | undefined> {
    if (tree.overlaps) return
    const start = await tree.baseline
    const files = await inventory(root, signal)
    const changed = watched ? corrections(root, tree, start, files, watched) : changedPaths(files, tree, start)
    partial ||= changed.partial
    const permitted = permissionsFor(root, access, watched, tree.moves)
    const names = await permitted(changed.selected, signal)
    if (watched && names.length !== changed.selected.length) partial = true
    if (!names.length || tree.overlaps) return
    const source = (name: string) => tree.moves.get(name)?.source ?? name
    const recheck = watched && Object.fromEntries(names.map(name => [name, watched.get(join(root, name))!.lines]))
    const result = await run<{ changes: Changes, partial: boolean }>(root, "analyse", {
      files: subset(files, names), before: subset(start.before, names, source), dirty: subset(start.dirty, names, source),
      recheck,
    }, signal)
    partial ||= result.partial
    const { changes } = result
    if (!tree.overlaps && Object.keys(changes).length) return { root, changes, files, moves: tree.moves, permitted }
  }

  async function finish() {
    try {
      const results = await Promise.all([...trees].map(([root, tree]) => compare(root, tree)))
      partial ||= Array.from(trees.values()).some(tree => tree.overlaps)
      const changed = results.filter((tree): tree is Tree => !!tree && !trees.get(tree.root)?.overlaps)
      const sessionRoot = !watched && changed.length > 1 ? await realpath(directory) : undefined
      return { ...evidenceFor(changed, signal, { sessionRoot, watched }), partial }
    } finally {
      release()
    }
  }

  return { before, finish }
}

function excerpt(source: string, start: number, end: number) {
  return source.split("\n").slice(start - 1, end).map((line, index) => `${start + index} ${line}`).join("\n")
}

type Locations = { sessionRoot?: string, watched?: ReadonlyMap<string, RecheckFile> }

function evidenceFor(trees: Tree[], signal: AbortSignal, { sessionRoot, watched }: Locations) {
  const changes: Changes = {}
  const paths = new Map<string, ReviewedFile & { absolute: string, addedLines: number }>()
  const prefix = (index: number) => trees.length > 1 ? `tree${index + 1}/` : ""
  trees.forEach(({ root, changes: local, files, moves }, index) => {
    for (const [path, change] of Object.entries(local)) {
      const alias = prefix(index) + path
      const absolute = join(root, path)
      changes[alias] = change
      const display = watched?.get(absolute)?.display ?? (sessionRoot ? relative(sessionRoot, absolute) : path)
      paths.set(alias, {
        absolute, display, addedLines: Object.keys(change.added).length,
        root, stamp: files[path].stamp!, movedThrough: moves.get(path)?.paths,
      })
    }
  })

  async function lookup(request: Lookup, deadline = signal): Promise<string> {
    const matches: string[] = []
    for (const [index, { root, files, permitted }] of trees.entries()) {
      const label = prefix(index)
      if ("path" in request && !request.path.startsWith(label)) continue
      const symbol = "symbol" in request ? request.symbol : undefined
      const names = "path" in request ? [request.path.slice(label.length)] : Object.keys(files)
      const allowed = await permitted(batch(files, names).selected, deadline, symbol)
      if (!allowed.length) continue
      const sources = await run<Sources>(root, "read", { files: subset(files, allowed) }, deadline)
      for (const [name, source] of Object.entries(sources)) {
        if ("path" in request) return excerpt(source, request.start, request.end) || UNAVAILABLE
        for (const [line, text] of source.split("\n").entries()) {
          if (text.includes(request.symbol)) matches.push(`${label}${name}:${line + 1}: ${text}`)
          if (matches.length >= MAX_MATCHES) return matches.join("\n")
        }
      }
    }
    return matches.join("\n") || UNAVAILABLE
  }

  async function current() {
    for (const { root, files, changes, permitted } of trees) {
      const latest = await inventory(root, signal)
      const names = Object.keys(files)
      if (Object.keys(latest).length !== names.length || names.some(name => latest[name]?.stamp !== files[name].stamp)) return false
      const changed = Object.keys(changes)
      if ((await permitted(changed, signal)).length !== changed.length) return false
    }
    return true
  }

  return { changes, lookup, current, paths, location: (path: string) => paths.get(path)?.absolute }
}
