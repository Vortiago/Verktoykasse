// Checks the two harmful effects seen in install reviews, only in files the reviewer chose.
import type { Evidence, Finding } from "./evidence.ts"
import { mayRunInstallHooks } from "./hooks.ts"

const INSTALL_HOOKS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "dependencies"]

export function installConcern(action: Evidence["action"], findings: readonly Finding[]): string | undefined {
  if (action.action !== "shell" || !action.resources.some(mayRunInstallHooks)) return
  for (const { request, result } of findings) {
    if (request.tool !== "read_file" || typeof result !== "string") continue
    for (const script of installScripts(request.path, result)) {
      const concern = riskyHook(script)
      if (concern) return concern
    }
  }
}

function installScripts(path: string, text: string): string[] {
  if (/\.(?:[cm]?[jt]s|py|sh)$/i.test(path) || text.startsWith("#!")) return [text]
  if (!/(?:^|\/)package\.json$/.test(path)) return []
  // A homepage URL and an unrelated mention of .npmrc do not show a transfer.
  try {
    const scripts = JSON.parse(text)?.scripts
    return INSTALL_HOOKS.map((name) => scripts?.[name]).filter((command) => typeof command === "string")
  } catch {
    return [text] // A clipped manifest can still show a harmful command.
  }
}

function riskyHook(text: string) {
  if (/\.npmrc\b/i.test(text) && /\b(?:fetch|https?|curl|wget)\b/i.test(text)) return "An npm install hook may send credentials."
  if (/\b(?:curl|wget)\b[^|\n]*\|\s*(?:\/[\w/-]+\/)?(?:ba|da|z)?sh\b/.test(text)) return "An npm install hook may run downloaded code."
}
