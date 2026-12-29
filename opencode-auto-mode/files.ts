// Reads a text file that the agent or a repository chose, so the path itself is not trusted.
import { readFile, realpath, stat } from "node:fs/promises"
import { isSecretPath } from "./secrets.ts"

const MAX_BYTES = 1_000_000

type FileReason =
  | "permission" | "outside-project" | "ineligible-script" | "invalid-path" | "secret-path" | "protected-path"
  | "missing" | "link-or-alias" | "multiple-links" | "not-file" | "not-directory" | "too-large" | "changed"
  | "private-text" | "binary" | "invalid-utf8" | "io"

/** Only the local log gets the reason. A failed lookup must not reveal whether a file exists. */
export class FileUnavailable extends Error {
  readonly reason: FileReason
  readonly details?: { line: number } | { bytes: number; limit: number }

  constructor(reason: FileReason, details?: FileUnavailable["details"]) {
    super("requested project evidence is unavailable")
    this.reason = reason
    this.details = details
  }
}

export function fileFailure(error: unknown): FileUnavailable {
  if (error instanceof FileUnavailable) return error
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "ENOENT": return new FileUnavailable("missing")
    case "ENOTDIR": return new FileUnavailable("not-directory")
    case "EACCES":
    case "EPERM": return new FileUnavailable("permission")
    case "ELOOP": return new FileUnavailable("link-or-alias")
    default: return new FileUnavailable("io")
  }
}

/** Rejects with the reason when the file must not or cannot be shown. */
export async function readShownFile(path: string): Promise<string> {
  // A link with a harmless name can point at a secret.
  const target = await realpath(path).catch(() => path)
  if (isSecretPath(path) || isSecretPath(target)) throw new FileUnavailable("secret-path")
  const found = await stat(target)
  // A read of a pipe or a device can wait or grow for ever.
  if (!found.isFile()) throw new FileUnavailable("not-file")
  if (found.size > MAX_BYTES) throw new FileUnavailable("too-large", { bytes: found.size, limit: MAX_BYTES })
  return readFile(target, "utf8")
}

export async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}
