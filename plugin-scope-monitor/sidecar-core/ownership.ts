// canonical source: sidecar-core/ownership.ts@39dda59 sha256:8ebfaa8e19d708cfb395ac988a594375c873e0a14be4cb0bc69b909c824c9283 - @generated vendored copy, do not edit here
// OpenCode can load a plugin again and drop the older copy without its cleanup, for example when a
// config change and a reload overlap. Two copies would then follow each session.

type Location = { readonly directory: string, readonly workspaceID?: string }
type Owner = { revision: number, controller: AbortController }
type Registry = { revision: number, owners: Map<string, Owner> }

/**
 * Call it when setup starts, because the newest setup wins even when an older one finishes last.
 * `takeOver` stops the copy that holds the location. It returns false, and stops this copy, when a
 * newer one holds it already.
 */
export function claimLocation(pluginID: string, { directory, workspaceID }: Location) {
  const registry = registryOf(pluginID)
  const owner: Owner = { revision: ++registry.revision, controller: new AbortController() }
  const key = JSON.stringify([directory, workspaceID])
  const { signal } = owner.controller
  const release = () => owner.controller.abort()

  function takeOver() {
    const previous = registry.owners.get(key)
    if (previous && previous.revision > owner.revision) {
      release()
      return false
    }
    previous?.controller.abort()
    registry.owners.set(key, owner)
    signal.addEventListener("abort", () => registry.owners.delete(key))
    return true
  }
  return { signal, takeOver, release }
}

/** Every copy of the plugin shares the global, also when OpenCode imports the module anew. */
function registryOf(pluginID: string): Registry {
  const shared = globalThis as { [key: symbol]: Registry | undefined }
  return (shared[Symbol.for(`${pluginID}.owners`)] ??= { revision: 0, owners: new Map() })
}
