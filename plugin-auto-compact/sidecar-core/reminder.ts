// canonical source: sidecar-core/reminder.ts@7f297d4 sha256:1649a045fa7a45cfd8683a3be4ee3c491d2c25d308a33dab0f6bcbef035c83f8 - @generated vendored copy, do not edit here
// Marks a prompt that a sidecar sends, so no other plugin takes it for the user's own words.

type Metadata = Readonly<Record<string, unknown>>

export const reminderMetadata = (pluginID: string) => ({ source: pluginID, sidecar: true })

/** A saved session can hold reminders from before the `sidecar` field, by their source alone. */
export function isSidecarPrompt({ metadata }: { readonly metadata?: Metadata }) {
  return metadata?.sidecar === true || metadata?.source === "tasklist-sidecar"
}
