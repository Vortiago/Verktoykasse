// canonical source: sidecar-core/watch.ts@21c1fbe sha256:a0ec1dea1392f04deea2905c441f397379a58e7012abff3b12ba395e01004d8e - @generated vendored copy, do not edit here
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

interface SessionReader<Value, Type extends string> extends Reader<Value> {
  data: Events<"server.connected" | "config.updated" | Type>
  /** Other events that call for a new read. */
  events?: readonly Type[]
  /** The events of the sidecar's RPC contract. */
  updates: Updates
  sessionID: string
  directory: string
}

const RECONNECTS = ["server.connected", "config.updated"] as const

/** Reads at once, after each `updated` event for the session, and after a reconnect or a config change. */
export function watchSession<Value, Type extends string = never>(
  { data, events = [], updates, sessionID, directory, ...reader }: SessionReader<Value, Type>,
) {
  const watch = watchEvents({ data, events: [...RECONNECTS, ...events], ...reader })
  let stopUpdates: (() => void) | undefined

  // A reconnect replaces the listener.
  function listen() {
    stopUpdates?.()
    stopUpdates = updates.on("updated", event => {
      if (event.data.sessionID !== sessionID) return
      if (event.location && event.location.directory !== directory) return
      void watch.refresh()
    })
  }
  listen()
  const stopReconnects = onEach(data, RECONNECTS, listen)
  return {
    ...watch,
    dispose() {
      watch.dispose()
      stopUpdates?.()
      stopReconnects()
    },
  }
}
