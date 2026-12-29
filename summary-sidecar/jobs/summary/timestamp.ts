// A pitch shows the local update time and the age of any later confirmation.

export interface SummaryTimes {
  updatedAt?: number
  checkedAt?: number
}

const MINUTE_MS = 60_000
const localTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" })
const relative = new Intl.RelativeTimeFormat("en-GB", { style: "short" })

function age(at: number, now: number) {
  const minutes = Math.floor((now - at) / MINUTE_MS)
  if (minutes < 1) return "just now"
  if (minutes < 60) return relative.format(-minutes, "minute")
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return relative.format(-hours, "hour")
  return relative.format(-Math.floor(hours / 24), "day")
}

export function summaryTimestamp({ updatedAt, checkedAt }: SummaryTimes, now: number) {
  const at = updatedAt ?? checkedAt
  if (at === undefined) return "Update time unknown"
  const label = updatedAt === undefined ? "Checked" : "Updated"
  // A remote server can be ahead of the terminal clock.
  const elapsed = at > now ? "" : ` (${age(at, now)})`
  const stamp = `${label} ${localTime.format(at)}${elapsed}`
  if (checkedAt === undefined || checkedAt === at) return stamp
  const check = checkedAt > now ? localTime.format(checkedAt) : age(checkedAt, now)
  return `${stamp} · Checked ${check}`
}

export function watchTimestamp(times: SummaryTimes, show: (label: string) => void) {
  const dates = [times.updatedAt, times.checkedAt].filter(at => at !== undefined)
  let timer: ReturnType<typeof setTimeout>
  function tick() {
    const now = Date.now()
    show(summaryTimestamp(times, now))
    if (!dates.length) return
    const delays = dates.map(at => at > now ? at - now : MINUTE_MS - (now - at) % MINUTE_MS)
    timer = setTimeout(tick, Math.min(MINUTE_MS, ...delays))
  }
  tick()
  return () => clearTimeout(timer)
}
