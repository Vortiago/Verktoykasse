// Recognises private text and paths whose names mark their contents as secret.

export const PRIVATE_TEXT = /\0|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*\S|bearer\s+\S|:\/\/[^/\s]+:[^/\s]+@/i

const SECRET_FILE =
  /^(\.env(\.(?!example$|sample$|template$).+)?|\.(netrc|npmrc|pypirc|yarnrc(\.ya?ml)?|pgpass|git-credentials)|credentials(\.\w+)?|auth\.json|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|kdbx))$/i
const SECRET_FOLDER = /(^|\/)\.(ssh|aws|gnupg|kube|azure|docker|config\/(gh|gcloud))(\/|$)/
const SECRET_SYSTEM_FILE = /^\/proc\/[^/]+\/environ$|^\/etc\/g?shadow|_history$/
// A glob can match a system secret file without naming it, such as `/proc/self/env*`.
const SECRET_SYSTEM_GLOB = /^\/proc\/[^/]+\/|^\/etc\//
// A pattern over dot files, such as `.e*v` or `~/.ss?/id`, can match any of the names above.
const DOT_FILE_PATTERN = /(^|\/)(\.[^/]*[*?[{]|[*?[{][^/]*\/\.)/

export function isSecretPath(nativePath: string): boolean {
  const path = nativePath.replaceAll("\\", "/")
  return (
    SECRET_FOLDER.test(path) ||
    SECRET_SYSTEM_FILE.test(path) ||
    (/[*?[]/.test(path) && SECRET_SYSTEM_GLOB.test(path)) ||
    DOT_FILE_PATTERN.test(path) ||
    SECRET_FILE.test(path.split("/").at(-1) ?? "")
  )
}
