// Finds the hook files that a git command runs. A checkout can bring its own through `core.hooksPath`.
import { execFile } from "node:child_process"
import { basename, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"
import { within } from "./commands.ts"
import { exists } from "./files.ts"

export interface GitCall {
  folder: string
  verb: string
  args: readonly string[]
  hookNames: string[]
  /** The `-c core.hooksPath=...` option. No other one, because this module runs git with it. */
  config: string[]
}

const COMMIT_HOOKS = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]
const MERGE_HOOKS = ["pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-merge"]
const REBASE_HOOKS = ["pre-rebase", "post-checkout", "post-rewrite"]
const HOOKS: Record<string, string[]> = {
  commit: [...COMMIT_HOOKS, "post-rewrite"],
  "cherry-pick": COMMIT_HOOKS,
  revert: COMMIT_HOOKS,
  merge: MERGE_HOOKS,
  pull: [...MERGE_HOOKS, ...REBASE_HOOKS],
  rebase: [...COMMIT_HOOKS, ...REBASE_HOOKS],
  push: ["pre-push"],
  checkout: ["post-checkout"],
  switch: ["post-checkout"],
  worktree: ["post-checkout"],
  am: ["applypatch-msg", "pre-applypatch", "post-applypatch"],
}

export function gitCall(args: readonly string[], folder: string): GitCall {
  const config: string[] = []
  let index = 0
  // After the subcommand, -C can name a commit instead of a directory.
  for (; index < args.length; index++) {
    const option = args[index] ?? ""
    if (!option.startsWith("-")) break
    if (option.startsWith("-C")) folder = within(folder, option.slice(2) || args[++index] || ".")
    if (option.startsWith("-c")) {
      const setting = option.slice(2) || args[++index] || ""
      if (/^core\.hookspath=/i.test(setting)) config.push("-c", setting)
    }
    if (["--git-dir", "--work-tree", "--namespace", "--config-env"].includes(option)) index++
  }
  const verb = args[index] ?? ""
  // Even a status check can refresh the index.
  const hookNames = [...(Object.hasOwn(HOOKS, verb) ? HOOKS[verb] ?? [] : []), "post-index-change", "reference-transaction"]
  return { folder, verb, args: args.slice(index + 1), hookNames, config }
}

export async function hookFiles({ folder, hookNames, config }: GitCall): Promise<string[]> {
  const hooks = await hooksFolder(folder, config)
  if (!hooks) return []
  // Husky's own folder holds wrappers. Each one runs the script of the same name in the folder above.
  const folders = basename(hooks) === "_" ? [hooks, dirname(hooks)] : [hooks]
  const paths = hookNames.flatMap((name) => folders.map((parent) => join(parent, name)))
  const found = await Promise.all(paths.map(async (path) => ((await exists(path)) ? [path] : [])))
  return found.flat()
}

async function hooksFolder(folder: string, config: readonly string[]): Promise<string | undefined> {
  try {
    const args = [...config, "rev-parse", "--git-path", "hooks"]
    const { stdout } = await promisify(execFile)("git", args, { cwd: folder })
    return resolve(folder, stdout.trim())
  } catch {
    return undefined // Not a git repository, so git runs no hook.
  }
}
