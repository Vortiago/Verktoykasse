// Reads a text file that the agent or a repository chose, so the path itself is not trusted.
import { readFile, realpath, stat } from "node:fs/promises"
import { isSecretPath } from "./secrets.ts"

const MAX_BYTES = 1_000_000

/** Rejects with the reason when the file must not or cannot be shown. */
export async function readShownFile(path: string): Promise<string> {
  // A link with a harmless name can point at a secret.
  const target = await realpath(path).catch(() => path)
  if (isSecretPath(path) || isSecretPath(target)) throw new Error("the name marks it as a secret")
  const found = await stat(target).catch(() => undefined)
  if (!found) throw new Error("the file could not be read")
  // A read of a pipe or a device can wait or grow for ever.
  if (!found.isFile()) throw new Error("it is not a regular file")
  if (found.size > MAX_BYTES) throw new Error(`${found.size} bytes is too large`)
  return readFile(target, "utf8")
}

export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}
