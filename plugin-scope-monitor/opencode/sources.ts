// Read the primary sources independently. An issue's neighbours only explain where work is tracked.
import { requirements, writtenRequirements, type Source } from "../jobs/scope/requirements.ts"
import { runRequest } from "../sidecar-core/request.ts"
import { issueReferences, readIssue, type GitHub } from "./github.ts"
import type { Scope } from "./scope.ts"

type Input = { key: string; issue: ReturnType<typeof issueReferences>[number] } | { key: string; text: string }

export interface Sources {
  github?: (signal: AbortSignal) => GitHub
  generate(prompt: string, signal: AbortSignal): Promise<string>
}

// A short request already fits in the dialog. Only longer specifications need a selection of lines.
const SHORT_REQUEST = 600
const MAX_ISSUES = 3

export function missingSources(scope: Scope, host: Sources) {
  const initial = scope.history[0]
  if (!initial) return []
  const inputs = new Map<string, Input>()
  if (initial.text.length > SHORT_REQUEST || initial.text.includes("\n")) {
    inputs.set("request", { key: "request", text: initial.text })
  }
  if (host.github) {
    for (const entry of scope.history) {
      if (entry.kind !== "initial" && entry.kind !== "instruction") continue
      for (const issue of issueReferences(entry.text)) {
        const key = `${issue.repository ?? ""}#${issue.number}`
        inputs.set(key, { key, issue })
      }
    }
  }
  return [...inputs.values()].slice(0, MAX_ISSUES + Number(inputs.has("request")))
    .filter(input => !scope.sources.some(source => source.key === input.key || source.ref === input.key))
}

export async function readSource(input: Input, host: Sources, signal: AbortSignal): Promise<Source> {
  const { key } = input
  const source: Source = {
    key, ref: key, title: "", comments: 0, related: [], criteria: [], exclusions: [], incomplete: false,
  }
  try {
    const details = "text" in input
      ? { ref: key, title: "Initial request", body: input.text, comments: [], related: [], incomplete: false }
      : await readIssue(input.issue, host.github!(signal), signal)
    if (!details) return source
    source.ref = details.ref
    source.title = details.title
    source.comments = details.comments.length
    source.related = details.related
    if ("text" in input && input.text.length <= SHORT_REQUEST) return { ...source, ...writtenRequirements(input.text) }
    try {
      const selected = await requirements(details, prompt => runRequest(signal, () => host.generate(prompt, signal)))
      return { ...source, ...selected, incomplete: details.incomplete || selected.incomplete }
    } catch {
      return { ...source, ...writtenRequirements(details.body), incomplete: true }
    }
  } catch {
    // A failed read must not turn a model error or private GitHub response into session text.
    return { ...source, incomplete: true }
  }
}
