import { summaryTimestamp, type SummaryTimes } from "../../jobs/summary/timestamp.ts"

const MINUTE_MS = 60_000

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
