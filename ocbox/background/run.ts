// Host-only, explicitly started by `ocbox.sh reports`.
import { readdir, writeFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { hostAPI } from "./host.ts"
import { activation, binding, state, workerID } from "./records.ts"

const stop = new AbortController()
for (const event of ["SIGTERM", "SIGINT"] as const) process.once(event, () => stop.abort())
const { signal } = stop

await writeFile(activation, `${Date.now()}\n`, { flag: "wx", mode: 0o600 }).catch(error => {
  if (error.code !== "EEXIST") throw error
})
let previousFailures = 0
while (!signal.aborted) {
  let failures = 0
  const locations = new Map<string, string>()
  const ready = new Map<string, boolean>()
  for (const worker of await readdir(state)) {
    if (signal.aborted) break
    if (!workerID.test(worker)) continue
    try {
      const thread = await binding(worker)
      if (!thread) continue
      const { owner, session } = thread
      let directory = locations.get(owner)
      if (!directory) {
        const { data } = await hostAPI("get", `/api/session/${owner}`, signal)
        if (data.id !== owner || data.time.archived || data.parentID) continue
        directory = String(data.location.directory)
        if (!directory.startsWith("/")) continue
        locations.set(owner, directory)
      }
      const location = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`
      if (!ready.has(directory)) {
        // A cold location needs a plugin-list request before its RPC is registered.
        const { data } = await hostAPI("get", `/api/plugin?${location}`, signal)
        ready.set(directory, data.some((plugin: { id: string, state: { status: string } }) =>
          plugin.id === "ocbox" && plugin.state.status === "active"))
      }
      if (!ready.get(directory)) {
        failures++
        continue
      }
      const { output } = await hostAPI("post", `/api/rpc/ocfleet-reports/reconcile?${location}`, signal,
        { input: { worker, session, owner } }, 30_000)
      if (!["current", "delivered", "deferred", "stale", "running"].includes(output.status)) failures++
    } catch {
      failures++
    }
  }
  if (!signal.aborted && failures !== previousFailures) {
    console.error(failures ? `ocfleet reports: ${failures} thread(s) unavailable; retrying` : "ocfleet reports: recovered")
    previousFailures = failures
  }
  await delay(5_000, undefined, { signal }).catch(error => {
    if (error.name !== "AbortError") throw error
  })
}
