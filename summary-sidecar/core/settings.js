// canonical source: tasklist-sidecar/core/settings.js@538493c sha256:a9d2b52174440759c115274c14c85c701f7add000a18bfc893383f0b9b0f92f3 - vendored copy, do not edit here
// The settings a user writes in the config of their tool.

const DEFAULT_MODEL = "anthropic/claude-haiku-5-5";
const DEFAULT_EFFORT = "low";

/** @typedef {{ model: { providerID: string, id: string }, effort: string | undefined }} Settings */

/**
 * The default effort belongs to the default model. Another model may not know it, so without an
 * `effort` that model uses its own default.
 * @param {Readonly<Record<string, unknown>>} options
 * @returns {Settings}
 */
export function readSettings(options) {
  const { model = DEFAULT_MODEL, effort = options.model === undefined ? DEFAULT_EFFORT : undefined } = options;
  const [, providerID, id] = (typeof model === "string" && /^([^/]+)\/(.+)$/.exec(model)) || [];
  if (!providerID || !id) throw new Error(`expected model as "provider/model", got ${JSON.stringify(model)}`);
  if (effort !== undefined && typeof effort !== "string") {
    throw new Error(`expected effort as text, got ${JSON.stringify(effort)}`);
  }
  return { model: { providerID, id }, effort };
}
