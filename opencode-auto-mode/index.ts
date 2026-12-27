// An OpenCode 2 plugin where a model reviews risky tool calls and allows, denies or asks. See README.md.
import { resolve } from "node:path"
import { startDeadline } from "./deadline.ts"
import {
  clip,
  findToolInput,
  firstAndNewest,
  questionAnswers,
  recentToolCalls,
  typedText,
  userMessages,
  type Evidence,
  type Message,
  type Script,
} from "./evidence.ts"
import type { Host, PermissionEvent, ToolEvent } from "./host.ts"
import { appendLog } from "./log.ts"
import { namesNotes, readNotes, setupCommand } from "./notes.ts"
import { resolveOptions, type Options } from "./options.ts"
import { describeProject, type Project } from "./project.ts"
import { createDenialCounter, decisionFor, review, type Decision } from "./reviewer.ts"
import { AutoMode } from "./rpc.ts"
import type { Rule } from "./rules.ts"
import { routeOf } from "./scope.ts"
import { hookRoute, readScripts } from "./scripts.ts"
import { isSecretPath } from "./secrets.ts"
import { targetsOf } from "./targets.ts"

const CODE_MODE_TOOL = "execute"
const MAX_DENIALS_IN_A_ROW = 3
const MAX_USER_MESSAGES = 30
const MAX_USER_MESSAGE_CHARS = 4_000
const MAX_ACTION_CHARS = 20_000
const MAX_REMEMBERED_CALLS = 200
const MAX_REACHED_FILES = 20
// The targets and the rules are normally known in milliseconds. A slow disk must not hold the call.
const MAX_LOOKUP_MS = 5_000

type Targets = readonly string[] | null
type Decide = (event: PermissionEvent, targets: Targets, input?: unknown) => Promise<Decision>

export default {
  id: "auto-mode",
  async setup(host: Host): Promise<void> {
    let options: Options
    try {
      options = resolveOptions(host.options)
    } catch (error) {
      // OpenCode skips a plugin whose setup throws, and every call would then run without review.
      const message = `Auto mode is off: ${error instanceof Error ? error.message : error}`
      const attended = host.options.attended !== false
      await installHooks(host, { mode: "enforce", attended, classifyAllShell: true }, async () => ({
        effect: attended ? "ask" : "deny",
        message,
      }))
      await host.rpc.register(AutoMode, { status: async () => ({ mode: "misconfigured" }) })
      return
    }
    const project = await describeProject(host.location.directory)
    await installHooks(host, options, createDecider(host, options, project))
    await host.command.transform((editor) => editor.add(setupCommand(host)))
    await host.rpc.register(AutoMode, { status: async () => ({ mode: options.mode, model: options.model }) })
  },
}

async function installHooks(
  host: Host,
  { mode, attended, classifyAllShell }: Pick<Options, "mode" | "attended" | "classifyAllShell">,
  decide: Decide,
): Promise<void> {
  const calls = new Map<string, ToolEvent>()
  await host.permission.hook("evaluate", async (event) => {
    if (event.effect === "deny") return
    const input = inputOf(event, calls)
    const [targets, rules, hooks] = await Promise.all([
      lookUp(targetsOf(event, input, host.location.directory)),
      lookUp(rulesFor(host, event)),
      event.action === "shell"
        ? lookUp(hookRoute(textField(input, "command") ?? "", resolve(host.location.directory, textField(input, "workdir") ?? ".")))
        : "run",
    ])
    const route = routeOf({ ...event, effect: event.effect }, { targets, rules, classifyAllShell })
    if (route === "run" && hooks === "run") {
      if (mode === "enforce") event.effect = "allow"
      return
    }
    // The notes steer every later review, so only the user can approve a change to them.
    if (namesNotes([...event.resources, ...(targets ?? [])])) {
      event.effect = attended ? "ask" : "deny"
      event.message = "This call names your standing notes for auto mode. They steer every later review."
      return
    }
    if (hooks === "ask" || hooks === null) {
      if (mode === "enforce") {
        event.effect = attended ? "ask" : "deny"
        event.message = "Auto mode found a custom script-shell or could not check the hook settings."
      }
      return
    }
    if (route === "ask") {
      if (mode === "enforce" && !attended) event.effect = "deny"
      return
    }
    if (mode === "log") {
      void decide({ ...event }, targets, input)
      return
    }
    const { effect, message } = await decide(event, targets, input)
    event.effect = effect
    event.message = message
  })

  // Code Mode runs its JavaScript without a permission check, so this asks for one.
  await host.tool.hook("execute.before", async (event) => {
    remember(calls, `${event.sessionID}:${event.id}`, event)
    if (event.tool !== CODE_MODE_TOOL) return
    const request = {
      sessionID: event.sessionID,
      action: CODE_MODE_TOOL,
      resources: [codeIn(event.input)],
      source: { type: "tool" as const, messageID: event.messageID, id: event.id },
    }
    if (mode === "log") void decide({ ...request, effect: "allow" }, [])
    else await host.permission.assert({ ...request, agent: event.agent })
  })
}

/**
 * The first call with an id is the one the model made. A call inside Code Mode has the id of its
 * snippet, so its own input is not known here.
 */
function remember(calls: Map<string, ToolEvent>, key: string, event: ToolEvent): void {
  if (!calls.has(key)) calls.set(key, event)
  const [oldest] = calls.keys()
  if (calls.size > MAX_REMEMBERED_CALLS && oldest) calls.delete(oldest)
}

function inputOf(event: PermissionEvent, calls: ReadonlyMap<string, ToolEvent>): unknown {
  const call = calls.get(`${event.sessionID}:${event.source?.id}`)
  return call?.tool === event.action ? call.input : undefined
}

/** The rules in the order OpenCode reads them. Null when the agent is unknown. */
async function rulesFor(host: Host, { sessionID, agent }: PermissionEvent): Promise<readonly Rule[] | null> {
  const session = await host.session.get({ sessionID })
  const agentID = agent ?? session.agent
  if (!agentID) return null
  const { data } = await host.agent.get({ agentID })
  return [...data.permissions, ...(session.permissions ?? [])]
}

/** Null when the lookup fails or takes too long. */
async function lookUp<T>(found: Promise<T>): Promise<T | null> {
  const deadline = startDeadline(MAX_LOOKUP_MS)
  try {
    return await deadline.hold(found, "not ready")
  } catch {
    return null
  } finally {
    deadline.clear()
  }
}

function createDecider(host: Host, options: Options, project: Project): Decide {
  const denials = createDenialCounter(MAX_DENIALS_IN_A_ROW)

  return async (event, targets, input) => {
    const startedAt = Date.now()
    const deadline = startDeadline(options.timeoutMs)
    const session = deadline.hold(sessionEvidence(host, event), "not ready")
    const evidence = session.then((found) => evidenceFor(event, targets, found, project, input))
    const result = await review(evidence, options, host.experimental.generate.text, deadline)
    const rootID = await session.then(
      (found) => found.rootID,
      () => event.sessionID,
    )
    const decision = decisionFor(result, rootID, denials)
    if (decision.effect === "ask" && !options.attended) decision.effect = "deny"
    void appendLog({
      mode: options.mode,
      model: options.model,
      sessionID: event.sessionID,
      action: event.action,
      resources: event.resources,
      configured: event.effect,
      ...decision,
      ...result,
      ms: Date.now() - startedAt,
    })
    return decision
  }
}

interface SessionEvidence {
  messages: readonly Message[]
  rootMessages: readonly Message[]
  rootID: string
  call: ReturnType<typeof findToolInput>
}

async function sessionEvidence(host: Host, event: PermissionEvent): Promise<SessionEvidence> {
  const { sessionID } = event
  const [messages, rootID] = await Promise.all([host.session.context({ sessionID }), rootSession(host, sessionID)])
  const rootMessages = rootID === sessionID ? messages : await host.session.context({ sessionID: rootID })
  return { messages, rootMessages, rootID, call: findToolInput(messages, event.source?.id) }
}

async function rootSession(host: Host, sessionID: string): Promise<string> {
  const { parentID } = await host.session.get({ sessionID })
  return parentID ? rootSession(host, parentID) : sessionID
}

async function evidenceFor(
  event: PermissionEvent,
  targets: Targets,
  session: SessionEvidence,
  project: Project,
  input: unknown,
): Promise<Evidence> {
  const { messages, rootMessages, rootID, call } = session
  const isSubagent = rootID !== event.sessionID
  const fromUser = [...userMessages(rootMessages), ...(isSubagent ? questionAnswers(messages) : [])]
  return {
    ...project,
    userNotes: await readNotes(),
    userMessages: firstAndNewest(fromUser, MAX_USER_MESSAGES).map((text) =>
      clip(text, MAX_USER_MESSAGE_CHARS),
    ),
    delegatedTask: isSubagent ? clip(messages.flatMap(typedText).at(-1) ?? "", MAX_USER_MESSAGE_CHARS) : undefined,
    recentToolCalls: recentToolCalls(messages, event.source?.id),
    scripts: await scriptsFor(event, input ?? call?.input, project.directory),
    reaches: reachedFiles(event, targets ?? []),
    action: {
      action: event.action,
      resources: event.resources.map((resource) => clip(resource, MAX_ACTION_CHARS)),
      tool: call?.tool,
      input: call?.input === undefined ? undefined : clip(JSON.stringify(call.input), MAX_ACTION_CHARS),
    },
  }
}

function reachedFiles({ action, resources }: PermissionEvent, targets: readonly string[]): string[] | undefined {
  const files = targets.filter((path) => (action === "edit" || isSecretPath(path)) && !resources.includes(path))
  return files.length > 0 ? files.slice(0, MAX_REACHED_FILES) : undefined
}

async function scriptsFor(event: PermissionEvent, input: unknown, directory: string): Promise<Script[]> {
  if (event.action !== "shell") return []
  const command = textField(input, "command") ?? event.resources.join("\n")
  return readScripts(command, resolve(directory, textField(input, "workdir") ?? "."))
}

function codeIn(input: unknown): string {
  return textField(input, "code") ?? JSON.stringify(input ?? {})
}

function textField(input: unknown, name: string): string | undefined {
  const value = (input as Record<string, unknown> | null | undefined)?.[name]
  return typeof value === "string" ? value : undefined
}
