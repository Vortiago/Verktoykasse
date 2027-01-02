// The footer and the open dialog follow one session. Only the elapsed time changes between events.
import type { Plugin } from "@opencode/plugin/tui"
import type { JSX } from "@opentui/solid"
import { openDialog } from "../sidecar-core/dialog.ts"
import { COMPARISON_TIMEOUT_MS, ReviewRPC, type Status } from "./rpc.ts"

// The interrupt hint and Auto Mode share the footer while the agent runs.
const FULL_PENDING_COLUMNS = 94
const SHORT_PENDING_COLUMNS = 86

export function warning(state: Status["state"]) {
  return ["failed", "delivery-failed", "route-error", "timeout", "invalid", "baseline", "partial", "overdue", "unverified"].includes(state)
}

export function footerTone({ state, findings }: Status) {
  if (warning(state)) return "error"
  if (state === "pending" || state === "open") return "warning"
  if (state === "running") return "base"
  if (state === "clean" || state === "resolved") return "success"
  if (findings.length && (state === "findings" || state === "local")) return "success"
  return "muted"
}

export function countLabel(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

export function label({ state, durationMs, findings, attempts, recheck }: Status, columns = Infinity) {
  const count = findings.length
  if (warning(state)) {
    if (recheck) return recheck.unverified ? "review: ⚠ unverified" : "review: ⚠"
    return count ? `review: ⚠ ${countLabel(count, "finding")}` : "review: ⚠"
  }
  if (state === "resolved") return "review: resolved"
  if (state === "open") return `review: ${recheck?.open ?? count} open`
  if (count && !recheck) return `review: ${count} sent`
  if (state === "running") {
    const tier = attempts?.at(-1)?.tier
    return `review: ${recheck ? "recheck " : ""}${tier ? `B${tier} · ` : ""}${Math.floor(durationMs / 1000)}s`
  }
  if (state === "clean") return "review: ✓"
  if (state === "no-changes") return "review: skipped"
  if (state === "pending") {
    if (columns < SHORT_PENDING_COLUMNS) return "R…"
    return columns < FULL_PENDING_COLUMNS ? "review…" : "review: pending"
  }
  if (state === "local" || state === "cancelled") return `review: ${state}`
  return "review: on"
}

export function watchReview(
  context: Plugin.Context,
  sessionID: string | undefined,
  location: { directory: string },
  show: (status: Status | undefined) => void,
) {
  const rpc = context.client.rpc(ReviewRPC)
  let current: Status | undefined
  let revision = 0
  let disposed = false
  let closeDialog: (() => void) | undefined
  let stop: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let recovery: ReturnType<typeof setTimeout> | undefined

  function stopClock() {
    clearInterval(timer)
    clearTimeout(recovery)
  }

  function publish(status: Status | undefined) {
    stopClock()
    if (!status) closeDialog?.()
    current = status
    show(status)
    if (status?.state !== "running") return
    // The client and a remote server can have different clocks.
    const start = performance.now() - status.durationMs
    timer = setInterval(() => show({ ...status, durationMs: performance.now() - start }), 1000)
    // A lost completion event must not leave the timer running indefinitely.
    if (status.remainingMs !== undefined) recovery = setTimeout(read, Math.min(2 ** 31 - 1, Math.ceil(status.remainingMs)))
  }

  async function read() {
    if (disposed) return
    const request = ++revision
    try {
      const input = closeDialog && current?.historyEnabled ? { sessionID, includeHistory: true } : { sessionID }
      const status = await rpc.status(input, { location }) as Status
      if (request === revision) publish(status.state ? status : undefined)
    } catch {
      // The plugin can disappear on reload. A stale label would claim it is still active.
      if (request === revision) publish(undefined)
    }
  }

  function connect() {
    if (disposed) return
    stop?.()
    if (sessionID) {
      stop = rpc.events.on("updated", event => {
        if (event.data.sessionID === sessionID && event.location.directory === location.directory) void read()
      })
    }
    void read()
  }

  connect()
  const offConnected = context.data.on("server.connected", connect)
  const offUpdated = context.data.on("config.updated", connect)
  const offIdle = context.data.on("session.idle", event => {
    if (current?.state !== "pending" || event.data.sessionID !== sessionID) return
    if (event.location && event.location.directory !== location.directory) return
    clearTimeout(recovery)
    recovery = setTimeout(read, 2 * COMPARISON_TIMEOUT_MS)
  })
  return {
    open(render: () => JSX.Element) {
      if (!current || closeDialog) return
      closeDialog = openDialog(context.ui.dialog, render, () => { closeDialog = undefined })
      if (current.historyEnabled || current.route?.some(tier => tier.windows)) void read()
    },
    dispose() {
      disposed = true
      revision++
      current = undefined
      stopClock()
      closeDialog?.()
      stop?.()
      offConnected()
      offUpdated()
      offIdle()
    },
  }
}
