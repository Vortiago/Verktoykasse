// canonical source: sidecar-core/watch.ts@4000ae9 sha256:7990e832309d5230c0a445e33b789a26b267ee1794fe9e265f4482235b5c35e6 - @generated vendored copy, do not edit here
// Keeps what the terminal shows in step with the server.

interface Reader<Value> {
  read(): Promise<Value>
  show(value: Value): void
  /** The read failed, for example because the server is down or the plugin is not loaded. */
  lost(): void
}

/** Reads can overlap. Only the newest one reaches `show` or `lost`. */
export function latestRead<Value>({ read, show, lost }: Reader<Value>) {
  let revision = 0

  /** Makes every earlier read stale. The result tells whether this is still the newest step. */
  function begin() {
    const started = ++revision
    return () => started === revision
  }

  async function refresh() {
    const isNewest = begin()
    let value: Value
    try {
      value = await read()
    } catch {
      if (isNewest()) lost()
      return
    }
    if (isNewest()) show(value)
  }
  return { begin, refresh }
}

interface Events<Type extends string> {
  on(type: Type, listener: () => void): () => void
}

/** Returns a function that removes the listener from every event. */
function onEach<Type extends string>(data: Events<Type>, types: readonly Type[], listener: () => void) {
  const stops = types.map(type => data.on(type, listener))
  return () => { for (const stop of stops) stop() }
}

/** Reads at once and after the events. `dispose` also drops a read in progress. */
export function watchEvents<Value, Type extends string>(
  { data, events, ...reader }: Reader<Value> & { data: Events<Type>, events: readonly Type[] },
) {
  const { begin, refresh } = latestRead(reader)
  // One reload can announce several changes. They lead to one read.
  function refreshSoon() {
    const isNewest = begin()
    queueMicrotask(() => { if (isNewest()) void refresh() })
  }
  void refresh()
  const stopEvents = onEach(data, events, refreshSoon)
  return {
    begin,
    refresh,
    dispose() {
      begin()
      stopEvents()
    },
  }
}

interface Updates {
  on(type: "updated", listener: (event: {
    readonly data: Readonly<Record<string, unknown>>
    readonly location?: { readonly directory: string }
  }) => void): () => void
}

interface SessionReader<Value, Type extends string> {
  /** The signal ends with the watch, or when the read takes too long. */
  read(signal: AbortSignal): Promise<Value>
  show(value: Value): void
  lost?(): void
  data: Events<typeof RECONNECTS[number] | Type>
  /** Other events that call for a new read. */
  events?: readonly Type[]
  /** The events of the sidecar's RPC contract. */
  updates: Updates
  sessionID: string
  directory: string
}

/** A plugin can finish its reload after `config.updated`. */
const RECONNECTS = ["server.connected", "config.updated", "plugin.updated"] as const
/** The server half can register its RPC after the first read, and no event says so. */
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000]
const READ_TIMEOUT_MS = 10_000

/**
 * Reads at once, after each `updated` event for the session, and after a reconnect or a reload.
 * A failed read is tried again a few times.
 */
export function watchSession<Value, Type extends string = never>(
  { data, events = [], updates, sessionID, directory, read, show, lost }: SessionReader<Value, Type>,
) {
  const lifetime = new AbortController()
  let failures = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let stopUpdates: (() => void) | undefined

  function clearRetries() {
    clearTimeout(retry)
    retry = undefined
    failures = 0
  }

  const watch = watchEvents({
    data,
    events: [...RECONNECTS, ...events],
    read: () => read(AbortSignal.any([lifetime.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])),
    show(value) {
      clearRetries()
      show(value)
    },
    lost() {
      lost?.()
      if (retry || failures === RETRY_DELAYS_MS.length) return
      retry = setTimeout(() => {
        retry = undefined
        void watch.refresh()
      }, RETRY_DELAYS_MS[failures++])
      retry.unref()
    },
  })

  function listen() {
    stopUpdates?.()
    // An event can still reach a listener that was just removed.
    let isCurrent = true
    const stop = updates.on("updated", event => {
      if (!isCurrent || event.data.sessionID !== sessionID) return
      if (event.location && event.location.directory !== directory) return
      void watch.refresh()
    })
    stopUpdates = () => {
      isCurrent = false
      stop()
    }
  }
  listen()
  const stopReconnects = onEach(data, RECONNECTS, () => {
    clearRetries()
    listen()
  })
  return {
    ...watch,
    dispose() {
      lifetime.abort()
      clearRetries()
      watch.dispose()
      stopUpdates?.()
      stopReconnects()
    },
  }
}
