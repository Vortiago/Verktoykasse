// An OpenCode 2 plugin where a model reviews risky tool calls and allows, denies or asks. See README.md.
import { reviewActivity } from "./activity.ts"
import { startDeadline } from "./deadline.ts"
import {
  clip,
  firstAndNewest,
  MAX_USER_MESSAGE_CHARS,
  messagePreview,
  typedText,
  type Evidence,
  type Inspect,
} from "./evidence.ts"
import { sessionHistory, type SessionEvidence } from "./history.ts"
import { checkHooks } from "./hooks.ts"
import type { Host, HostEvent, PermissionEvent, SessionEvent, ToolEvent } from "./host.ts"
import { inspector } from "./inspect.ts"
import { fileLog, isRecommendation, logDecision, permissionReplies, type Evaluation } from "./log.ts"
import { namesNotes, readNotes, setupCommand } from "./notes.ts"
import { resolveOptions, type Options } from "./options.ts"
import { describeProject, instructionPreview, type Project } from "./project.ts"
import { createDenialCounter, decisionFor, review } from "./reviewer.ts"
import { AutoMode, type Status } from "./rpc.ts"
import type { Rule } from "./rules.ts"
import { routeOf } from "./scope.ts"
import { isSecretPath } from "./secrets.ts"
import { targetsOf } from "./targets.ts"

const CODE_MODE_TOOL = "execute"
const MAX_DENIALS_IN_A_ROW = 3
const MAX_USER_MESSAGES = 30
const MAX_REMEMBERED_CALLS = 200
const MAX_REACHED_FILES = 20
// The targets and the rules are normally known in milliseconds. A slow disk must not hold the call.
const MAX_LOOKUP_MS = 5_000

interface Checks {
  targets: readonly string[] | null
  rules: readonly Rule[] | null
  hooks?: string[]
  input?: unknown
}

type Decide = (event: PermissionEvent, checks: Checks) => Promise<Evaluation>
type HookOptions = Pick<Options, "attended" | "classifyAllShell" | "logging"> & { mode: Status["mode"] }

export default {
  id: "auto-mode",
  async setup(host: Host) {
    let options: Options
    try {
      options = resolveOptions(host.options)
    } catch (error) {
      // OpenCode skips a plugin whose setup throws, and every call would then run without review.
      const message = `Auto mode is off: ${error instanceof Error ? error.message : error}`
      const attended = host.options.attended !== false
      const logging = host.options.logging === true
      await installHooks(host, { mode: "misconfigured", attended, logging, classifyAllShell: true }, async () => ({
        route: "misconfigured",
        effect: attended ? "ask" : "deny",
        message,
      }))
      await host.rpc.register(AutoMode, { status: async () => ({ mode: "misconfigured", logging }) })
      return followEvents(host, { logging })
    }
    const project = await describeProject(host.location.directory)
    const { decide, onEvent, activity } = await createDecider(host, options, project)
    await installHooks(host, options, decide)
    await host.command.transform((editor) => editor.add(setupCommand(host)))
    const { mode, quickModel, fullModel, attended, logging, backupModel, timeoutMs, backupTimeoutMs } = options
    const backup = backupModel && { backupModel, timeoutMs, backupTimeoutMs }
    await host.rpc.register(AutoMode, {
      status: async (input) => {
        const { sessionID } = input as { sessionID?: string }
        const settings = { mode, quickModel, fullModel, attended, logging, ...backup }
        return sessionID ? { ...settings, reviews: activity.list(sessionID) } : settings
      },
    })
    return followEvents(host, options, onEvent)
  },
}

function followEvents(host: Host, { logging }: Pick<Options, "logging">, onSession?: (event: SessionEvent) => Promise<void>) {
  const logReply = logging ? permissionReplies(host.location) : undefined
  const types: HostEvent["type"][] = []
  if (logReply) types.push("permission.asked", "permission.replied")
  if (onSession) types.push(
    "session.compaction.started", "session.inbox.delivered", "session.tool.success", "session.revert.committed", "session.deleted",
  )
  if (!types.length) return
  const controller = new AbortController()
  const { signal } = controller
  async function follow() {
    for await (const event of host.event.subscribe({ types, signal })) {
      if (event.type === "permission.asked" || event.type === "permission.replied") logReply?.(event)
      else if (onSession) await lookUp(onSession(event))
    }
  }
  void follow().catch((error) => {
    if (!signal.aborted) console.error("auto-mode: the event stream ended", error)
  })
  return () => controller.abort()
}

async function installHooks(host: Host, { mode, attended, logging, classifyAllShell }: HookOptions, decide: Decide) {
  const calls = new Map<string, ToolEvent>()
  const prompt = attended ? "ask" : "deny"

  function finish(event: PermissionEvent, decision: Evaluation) {
    const configured = event.effect
    if (!isRecommendation(mode, decision.route)) {
      event.effect = decision.effect
      if (decision.route === "review" || decision.message) event.message = decision.message
    }
    if (logging) logDecision(event, { mode, attended, directory: host.location.directory, configured, ...decision })
  }

  async function reviewCall(event: PermissionEvent, checks: Checks) {
    finish(event, await decide(event, checks))
  }

  await host.permission.hook("evaluate", async (event) => {
    if (event.effect === "deny") return finish(event, { route: "prior-deny", effect: "deny" })
    const input = inputOf(event, calls)
    const [targets, rules, hooks] = await Promise.all([
      lookUp(targetsOf(event, input, host.location.directory)),
      lookUp(rulesFor(host, event)),
      event.action === "shell"
        ? lookUp(checkHooks(textField(input, "command") ?? event.resources.join("\n"), host.location.directory, textField(input, "workdir")))
        : { route: "run", files: [] },
    ])
    const route = routeOf({ ...event, effect: event.effect }, { targets, rules, classifyAllShell })
    if (hooks?.route === "run" && (route === "read-only" || route === "project-edit" || route === "allow-rule")) {
      return finish(event, { route, effect: "allow" })
    }
    if (namesNotes([...event.resources, ...(targets ?? [])])) {
      return finish(event, {
        route: "standing-notes", effect: prompt,
        message: "This call names your standing notes for auto mode. They steer every later review.",
      })
    }
    if (!hooks || hooks.route === "ask") {
      return finish(event, {
        route: "hook-settings", effect: prompt,
        message: "Auto mode found a custom script-shell or could not check the hook settings.",
      })
    }
    if (route === "ask") return finish(event, { route, effect: prompt })
    const checks = { targets, rules, input, hooks: hooks.files.length ? hooks.files : undefined }
    if (mode === "log") return void reviewCall({ ...event }, checks)
    return reviewCall(event, checks)
  })

  // Code Mode runs its JavaScript without a permission check, so this asks for one.
  await host.tool.hook("execute.before", async (event) => {
    remember(calls, `${event.sessionID}:${event.messageID}:${event.id}`, event)
    if (event.tool !== CODE_MODE_TOOL) return
    const request = {
      sessionID: event.sessionID,
      agent: event.agent,
      action: CODE_MODE_TOOL,
      resources: [codeIn(event.input)],
      source: { type: "tool" as const, messageID: event.messageID, id: event.id },
    }
    if (mode !== "log") return host.permission.assert(request)
    const logged = { ...request, effect: "allow" as const }
    void lookUp(rulesFor(host, logged)).then((rules) => reviewCall(logged, { targets: [], rules, input: event.input }))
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
  if (!event.source) return
  const call = calls.get(`${event.sessionID}:${event.source.messageID}:${event.source.id}`)
  return call?.tool === event.action ? call.input : undefined
}

/** A nested tool can share its caller's id. Both the permission and the tool must name this command. */
function currentCommand(event: PermissionEvent, input: unknown, call: SessionEvidence["call"]) {
  if (event.action !== "shell" || (call && call.tool !== "shell")) return
  const command = textField(input ?? call?.input, "command")
  const [first] = event.resources
  if (!first || !command?.startsWith(first)) return
  if (event.resources.length === 1) return command === first ? first : undefined
  // OpenCode can give an exit status report its own resource. Only the first command can name a script.
  if (/^[ \t]*(?:\n|;|&&|\|\|)/.test(command.slice(first.length))) return first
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

async function createDecider(host: Host, options: Options, project: Project) {
  const denials = createDenialCounter(MAX_DENIALS_IN_A_ROW)
  const activity = reviewActivity()
  const history = sessionHistory(host.session)
  await host.session.hook("compaction", async ({ sessionID }) => {
    await lookUp(history.remember(sessionID))
  })

  const onEvent = (event: SessionEvent) => {
    if (event.type === "session.deleted") {
      denials.forget(event.data.sessionID)
      activity.forget(event.data.sessionID)
    }
    return history.onEvent(event)
  }
  const decide: Decide = async (event, checks) => {
    const startedAt = Date.now()
    const current = activity.start(event.sessionID, event.action, startedAt)
    const deadline = startDeadline(options.timeoutMs)
    const session = deadline.hold(history.read(event), "not ready").then((found) => ({
      ...found,
      ...inspector({
        directory: project.directory, rules: checks.rules, hooks: checks.hooks,
        messages: found.messages, userMessages: found.fromUser, source: event.source,
        command: currentCommand(event, checks.input, found.call),
        shell: event.action === "shell" ? event.resources.join("\n") : undefined,
        workdir: found.call?.tool === CODE_MODE_TOOL ? null : textField(checks.input ?? found.call?.input, "workdir"),
      }),
    }))
    const evidence = session.then((found) => evidenceFor(event, checks, found, project))
    const files = options.logging ? fileLog(current.trace) : undefined
    const inspect: Inspect = async (request) => {
      const source = await session
      return files ? files.inspect(source, request) : source.inspect(request)
    }
    const result = await review(evidence, { ...options, inspect, trace: current.trace }, host.experimental.generate.text, deadline)
    const rootID = await session.then(
      (found) => found.rootID,
      () => event.sessionID,
    )
    const decision = decisionFor(result, rootID, denials)
    if (decision.effect === "ask" && !options.attended) decision.effect = "deny"
    const ms = Date.now() - startedAt
    current.finish(result, decision.effect, ms)
    return {
      route: "review",
      model: options.fullModel,
      rootID: rootID === event.sessionID ? undefined : rootID,
      ...decision,
      ...result,
      fileRequests: files?.snapshot(),
      ms,
    }
  }
  return { decide, onEvent, activity }
}

async function evidenceFor(
  event: PermissionEvent,
  { targets, input, hooks }: Checks,
  session: SessionEvidence & Pick<Evidence, "recentToolCalls" | "temporaryScript" | "possibleSecretPush">,
  project: Project,
): Promise<Evidence> {
  const { messages, fromUser, rootID, call, recentToolCalls, temporaryScript } = session
  const isSubagent = rootID !== event.sessionID
  const toolInput = input ?? call?.input
  return {
    ...project,
    instructions: project.instructions.map(({ source, text }) => ({ source, text: instructionPreview(text, event.resources[0]) })),
    userNotes: await readNotes(),
    userMessages: firstAndNewest(fromUser, MAX_USER_MESSAGES).map(messagePreview),
    hasEarlierMessages: fromUser.length > MAX_USER_MESSAGES || undefined,
    delegatedTask: isSubagent ? clip(messages.flatMap(typedText).at(-1) ?? "", MAX_USER_MESSAGE_CHARS) : undefined,
    recentToolCalls,
    temporaryScript,
    possibleSecretPush: session.possibleSecretPush,
    hooks,
    reaches: reachedFiles(event, targets ?? []),
    action: {
      action: event.action,
      resources: event.resources,
      tool: call?.tool ?? event.action,
      input: toolInput === undefined ? undefined : JSON.stringify(toolInput),
    },
  }
}

function reachedFiles({ action, resources }: PermissionEvent, targets: readonly string[]): string[] | undefined {
  const files = targets.filter((path) => (action === "edit" || isSecretPath(path)) && !resources.includes(path))
  return files.length > 0 ? files.slice(0, MAX_REACHED_FILES) : undefined
}

function codeIn(input: unknown): string {
  return textField(input, "code") ?? JSON.stringify(input ?? {})
}

function textField(input: unknown, name: string): string | undefined {
  const value = (input as Record<string, unknown> | null | undefined)?.[name]
  return typeof value === "string" ? value : undefined
}
