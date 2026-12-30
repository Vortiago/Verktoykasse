// canonical source: sidecar-core/claude-code/transcript.ts@e5bbf2b sha256:83df015ed755b537ac603ef9ef039b5911aadeacbbba18e115ec0da519f9496a - @generated vendored copy, do not edit here
// Turns a row of a Claude Code conversation into the messages a job reads.
import type { Message, Role } from "../sidecar.js"
import { shorten } from "../transcript.js"

export interface ToolUse {
  readonly tool: string
  readonly input?: unknown
  /** The result as the model saw it. Absent while the tool runs. */
  readonly text?: string
  readonly isError?: boolean
}

export interface Row {
  readonly uuid: string
  readonly role: "user" | "assistant"
  readonly text: string
  readonly toolUses?: readonly ToolUse[]
}

export interface Reading {
  /** The name of this plugin, to recognise its own reminders. */
  self: string
  isRunning: boolean
  /** The text the job reads about a tool, or undefined for none. */
  readTool(use: ToolUse): string | undefined
}

const MESSAGE_CHARS = 6_000

const COMPACTION = "This session is being continued from"
const NOTICES = ["<task-notification", "Another Claude session sent a message", COMPACTION]
// A local command, its output and the engine's own reminders carry nothing for a job. The output of
// a `!` command does not say whether it worked, so it proves nothing either.
const SKIPPED = ["<command-name>", "<local-command-", "<bash-", "<system-reminder>", "<artifact-content-authored-by-others", "[Request interrupted"]

/** What the main model still has: the last compaction summary, and the rows after it. */
export const sinceCompaction = (rows: readonly Row[]) =>
  rows.slice(Math.max(0, rows.findLastIndex(({ role, text }) => role === "user" && text.startsWith(COMPACTION))))

export function readRow({ uuid, role, text, toolUses = [] }: Row, { self, isRunning, readTool }: Reading): Message[] {
  const messages: Message[] = []
  function add(id: string, role: Role, text: string, isComplete = true) {
    if (text.trim()) messages.push({ id, role, text: shorten(text.trim(), MESSAGE_CHARS), isComplete })
  }

  const said = role === "assistant" ? { role, text } : readUserRow(text.trim(), self)
  if (said) add(uuid, said.role, said.text)
  for (const [index, use] of toolUses.entries()) {
    const isPending = isRunning && use.text === undefined
    // A pending tool holds its place, or its result would count as read before it arrives.
    add(`${uuid}:${index}`, "tool", readTool(use) ?? (isPending ? use.tool : ""), !isPending)
  }
  return messages
}

/** Claude Code puts its own notices in user rows, so only the opening words tell them apart. */
function readUserRow(text: string, self: string): { role: Role, text: string } | undefined {
  if (SKIPPED.some(opening => text.startsWith(opening))) return
  if (text.startsWith("<command-message>")) return { role: "user", text: `${tag(text, "command-name")} ${tag(text, "command-args")}` }
  if (text.startsWith(`The ${self} plugin sent a message:`)) return { role: "reminder", text }
  if (/^The \S+ plugin sent a message:/.test(text) || NOTICES.some(opening => text.startsWith(opening))) return { role: "notice", text }
  return { role: "user", text }
}

const tag = (text: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim() ?? ""
