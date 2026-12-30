import { watchSession } from "../../sidecar-core/watch.ts"
import type { WireList } from "./rpc.ts"

const RETRY_DELAYS = [1_000, 3_000, 10_000, 30_000]
const READ_TIMEOUT = 10_000
type Reader = Parameters<typeof watchSession<WireList, "plugin.updated">>[0]
type Options = Omit<Reader, "events" | "lost" | "read"> & {
  read(signal: AbortSignal): Promise<WireList>
}

/** Retry temporary RPC failures only while this sidebar is mounted. */
export function watchPullRequests({ read, show, data, updates, ...options }: Options) {
  const lifetime = new AbortController()
  let failures = 0
  let retry: ReturnType<typeof setTimeout> | undefined

  function reset() {
    clearTimeout(retry)
    retry = undefined
    failures = 0
  }

  const watch = watchSession({
    ...options,
    data: {
      on(type, listener) {
        const refresh = () => {
          if (lifetime.signal.aborted) return
          reset()
          listener()
        }
        const stop = data.on(type, refresh)
        if (type !== "config.updated") return stop
        // A local plugin can finish reloading after config.updated. Refresh and
        // rebind the RPC listener when OpenCode announces that change as well.
        const stopPlugin = data.on("plugin.updated", refresh)
        return () => { stop(); stopPlugin() }
      },
    },
    updates: {
      on(type, listener) {
        let subscribed = true
        const unsubscribe = updates.on(type, event => {
          if (subscribed && !lifetime.signal.aborted) listener(event)
        })
        return () => {
          subscribed = false
          unsubscribe()
        }
      },
    },
    read: () => read(AbortSignal.any([lifetime.signal, AbortSignal.timeout(READ_TIMEOUT)])),
    show(value) {
      if (lifetime.signal.aborted) return
      reset()
      show(value)
    },
    lost() {
      if (lifetime.signal.aborted || retry !== undefined || failures === RETRY_DELAYS.length) return
      retry = setTimeout(() => {
        retry = undefined
        void watch.refresh()
      }, RETRY_DELAYS[failures++])
      retry.unref()
    },
  })

  return {
    dispose() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      reset()
      watch.dispose()
    },
  }
}
