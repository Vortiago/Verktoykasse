// canonical source: sidecar-core/watch.ts@8e9ceb7 sha256:08d5fca01b40a0d810f3d721c09e38ee679c6bc2335ca11489b1464cf518c047 - vendored copy, do not edit here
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
export function onEach<Type extends string>(data: Events<Type>, types: readonly Type[], listener: () => void) {
  const stops = types.map(type => data.on(type, listener))
  return () => { for (const stop of stops) stop() }
}

/** Reads at once and after each event. `dispose` also drops a read in progress. */
export function watchEvents<Value, Type extends string>(
  { data, events, ...reader }: Reader<Value> & { data: Events<Type>, events: readonly Type[] },
) {
  const { begin, refresh } = latestRead(reader)
  void refresh()
  const stopEvents = onEach(data, events, refresh)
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

/** Reads at once, after each `updated` event for the session, and after a reconnect or a config change. */
export function watchSession<Value, Type extends string = never>(
  { data, events = [], updates, sessionID, directory, ...reader }: SessionReader<Value, Type>,
) {
  const { begin, refresh } = latestRead(reader)
  let stopUpdates: (() => void) | undefined

  // A reconnect replaces the listener.
  function connect() {
    stopUpdates?.()
    stopUpdates = updates.on("updated", event => {
      if (event.data.sessionID !== sessionID) return
      if (event.location && event.location.directory !== directory) return
      void refresh()
    })
    void refresh()
  }
  connect()
  const stopConnects = onEach(data, ["server.connected", "config.updated"], connect)
  const stopEvents = onEach(data, events, refresh)
  return {
    begin,
    refresh,
    dispose() {
      begin()
      stopUpdates?.()
      stopConnects()
      stopEvents()
    },
  }
}
