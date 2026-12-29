// Marks a prompt that a sidecar sends, so no other plugin takes it for the user's own words.

type Metadata = Readonly<Record<string, unknown>>

export const reminderMetadata = (pluginID: string) => ({ source: pluginID, sidecar: true })

/** A saved session can hold reminders from before the `sidecar` field, by their source alone. */
export function isSidecarPrompt({ metadata }: { readonly metadata?: Metadata }) {
  return metadata?.sidecar === true || metadata?.source === "tasklist-sidecar"
}
