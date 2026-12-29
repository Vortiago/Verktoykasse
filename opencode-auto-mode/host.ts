// The part of OpenCode's plugin API this plugin uses, written out so it needs no package at runtime
// or for the type check. Checked against @opencode/plugin 2.6.7.
import type { Message } from "./evidence.ts"
import type { Generate } from "./reviewer.ts"
import type { AutoMode, Status } from "./rpc.ts"
import type { Effect, Rule } from "./rules.ts"

export interface ToolSource {
  readonly type: "tool"
  readonly messageID: string
  readonly id: string
}

/** The hook's caller applies `effect` and `message` after the hook returns. */
export interface PermissionEvent {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly source?: ToolSource
  effect: Effect
  message?: string
}

export interface ToolEvent {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly messageID: string
  readonly id: string
  input: unknown
}

export type SessionEvent =
  | { type: "session.compaction.started"; id: string; data: { sessionID: string; reason: "manual" | "auto" } }
  | { type: "session.tool.success"; data: { sessionID: string; metadata?: Readonly<Record<string, unknown>> } }
  | { type: "session.inbox.delivered" | "session.revert.committed" | "session.deleted"; data: { sessionID: string } }

type Delivery = "steer" | "queue"

export interface Command {
  name: string
  description: string
  execute(input: { readonly sessionID: string; readonly delivery: Delivery }): Promise<void>
}

export interface Host {
  readonly options: Readonly<Record<string, unknown>>
  readonly location: { readonly directory: string }
  readonly event: {
    subscribe(options: { types: readonly SessionEvent["type"][]; signal: AbortSignal }): AsyncIterable<SessionEvent>
  }
  readonly session: {
    hook(name: "compaction", callback: (event: { sessionID: string }) => Promise<void>): Promise<unknown>
    context(input: { sessionID: string }): Promise<readonly Message[]>
    get(input: { sessionID: string }): Promise<{ parentID?: string; agent?: string; permissions?: readonly Rule[] }>
    prompt(input: { sessionID: string; text: string; delivery: Delivery }): Promise<unknown>
  }
  readonly agent: {
    get(input: { agentID: string }): Promise<{ data: { permissions: readonly Rule[] } }>
  }
  readonly command: {
    transform(edit: (editor: { add(command: Command): void }) => void): Promise<unknown>
  }
  readonly permission: {
    hook(name: "evaluate", callback: (event: PermissionEvent) => Promise<void>): Promise<unknown>
    /** Rejects when the call is denied. */
    assert(input: {
      sessionID: string
      agent: string
      action: string
      resources: string[]
      source: ToolSource
    }): Promise<void>
  }
  readonly tool: {
    hook(name: "execute.before", callback: (event: ToolEvent) => Promise<void>): Promise<unknown>
  }
  readonly rpc: {
    register(contract: typeof AutoMode, handlers: { status(input: unknown): Promise<Status> }): Promise<unknown>
  }
  readonly experimental: { readonly generate: { readonly text: Generate } }
}
