// An OpenCode 2 plugin where a model reviews risky tool calls and allows, denies or asks. See README.md.
import { resolve } from "node:path"
import { startDeadline, type Deadline } from "./deadline.ts"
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
import { needsReview } from "./scope.ts"
import { readScripts } from "./scripts.ts"
import { isSecretPath } from "./secrets.ts"
import { targetsOf } from "./targets.ts"

const CODE_MODE_TOOL = "execute"
const MAX_DENIALS_IN_A_ROW = 3
const MAX_USER_MESSAGES = 30
const MAX_USER_MESSAGE_CHARS = 4_000
const MAX_ACTION_CHARS = 20_000
const MAX_REMEMBERED_CALLS = 200
const MAX_REACHED_FILES = 20
// The targets are normally known in milliseconds. A slow disk must not hold the call.
const MAX_LOOKUP_MS = 5_000

type Targets = readonly string[] | null
type Decide = (event: PermissionEvent, targets: Targets) => Promise<Decision>

export default {
  id: "auto-mode",
  async setup(host: Host): Promise<void> {
    let options: Options
    try {
      options = resolveOptions(host.options)
    } catch (error) {
      // OpenCode skips a plugin whose setup throws, and every call would then run without review.
      const message = `Auto mode is off: ${error instanceof Error ? error.message : error}`
      await installHooks(host, { mode: "enforce", attended: true }, async () => ({ effect: "ask", message }))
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
  { mode, attended }: Pick<Options, "mode" | "attended">,
  decide: Decide,
): Promise<void> {
  const calls = new Map<string, ToolEvent>()
  await host.permission.hook("evaluate", async (event) => {
    const targets = await lookUpTargets(event, calls, host.location.directory)
    if (!needsReview(event, targets)) return
    // The notes steer every later review, so only the user can approve a change to them.
    if (namesNotes([...event.resources, ...(targets ?? [])])) {
      event.effect = attended ? "ask" : "deny"
      event.message = "This call names your standing notes for auto mode. They steer every later review."
      return
    }
    if (mode === "log") {
      void decide({ ...event }, targets)
      return
    }
    const { effect, message } = await decide(event, targets)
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

async function lookUpTargets(
  event: PermissionEvent,
  calls: ReadonlyMap<string, ToolEvent>,
  directory: string,
): Promise<Targets> {
  if (event.effect === "deny") return []
  const call = calls.get(`${event.sessionID}:${event.source?.id}`)
  const input = call?.tool === event.action ? call.input : undefined
  const deadline = startDeadline(MAX_LOOKUP_MS)
  try {
    return await deadline.hold(targetsOf(event, input, directory), "not ready")
  } catch {
    return null
  } finally {
    deadline.clear()
  }
}

/** One tool call can raise several permission checks. They share one review of the whole call. */
function createDecider(host: Host, options: Options, project: Project): Decide {
  const denials = createDenialCounter(MAX_DENIALS_IN_A_ROW)
  const decisions = new Map<string, Promise<Decision>>()

  const decide = async (
    event: PermissionEvent,
    targets: Targets,
    session: Promise<SessionEvidence>,
    deadline: Deadline,
  ): Promise<Decision> => {
    const startedAt = Date.now()
    const evidence = session.then((found) => evidenceFor(event, targets, found, project))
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

  return async (event, targets) => {
    const deadline = startDeadline(options.timeoutMs)
    const session = deadline.hold(sessionEvidence(host, event), "not ready")
    const callID = event.source?.id
    if (!callID || !(await showsWholeCall(session))) return decide(event, targets, session, deadline)

    // A later check of the same call can find a secret file that this one did not.
    const reached = targets === null ? "unknown" : (reachedFiles(event, targets) ?? [])
    const key = JSON.stringify([event.sessionID, callID, reached])
    const known = decisions.get(key)
    if (known) {
      deadline.clear()
      return known
    }
    const decision = decide(event, targets, session, deadline)
    decisions.set(key, decision)
    const [oldest] = decisions.keys()
    if (decisions.size > MAX_REMEMBERED_CALLS && oldest) decisions.delete(oldest)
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

/**
 * Only a review that saw the whole call can speak for its other checks. A call inside Code Mode
 * carries the id of its snippet, which does not show what that one call does.
 */
async function showsWholeCall(session: Promise<SessionEvidence>): Promise<boolean> {
  try {
    const { call } = await session
    return call?.input !== undefined && call.tool !== CODE_MODE_TOOL
  } catch {
    return false // The review reads the same evidence, and reports the failure.
  }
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
    scripts: await scriptsFor(event, call, project.directory),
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

/** Goes by the tool, not the check: a shell call can raise a folder check before its shell check. */
async function scriptsFor(event: PermissionEvent, call: SessionEvidence["call"], directory: string): Promise<Script[]> {
  if (event.action !== "shell" && call?.tool !== "shell") return []
  const command = textField(call?.input, "command") ?? event.resources.join("\n")
  return readScripts(command, resolve(directory, textField(call?.input, "workdir") ?? "."))
}

function codeIn(input: unknown): string {
  return textField(input, "code") ?? JSON.stringify(input ?? {})
}

function textField(input: unknown, name: string): string | undefined {
  const value = (input as Record<string, unknown> | null | undefined)?.[name]
  return typeof value === "string" ? value : undefined
}
