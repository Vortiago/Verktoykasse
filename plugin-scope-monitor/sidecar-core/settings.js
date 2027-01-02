// canonical source: sidecar-core/settings.js@39dda59 sha256:003bae5dcfb3f35a15235ed062537029254bf4f5f34152a902b7ff60a520ea64 - @generated vendored copy, do not edit here
// The model settings a user writes in the config of their tool, and the status a sidebar shows.

/** @typedef {{ model: { providerID: string, id: string }, effort: string | undefined }} Settings */

const DEFAULTS = { model: "anthropic/claude-haiku-5-5", effort: "low" };

/**
 * The default effort belongs to the default model. Another model may not know it, so without an
 * `effort` that model uses its own default.
 * @param {Readonly<Record<string, unknown>>} options
 * @param {{ model: string, effort: string }} [defaults]
 * @returns {Settings}
 */
export function readSettings(options, defaults = DEFAULTS) {
  const { model = defaults.model, effort = options.model === undefined ? defaults.effort : undefined } = options;
  const [, providerID, id] = (typeof model === "string" && /^([^/]+)\/(.+)$/.exec(model)) || [];
  if (!providerID || !id) throw new Error(`expected model as "provider/model", got ${JSON.stringify(model)}`);
  if (effort !== undefined && typeof effort !== "string") {
    throw new Error(`expected effort as text, got ${JSON.stringify(effort)}`);
  }
  return { model: { providerID, id }, effort };
}

/**
 * What every sidecar tells its sidebar. `effort` is absent when the model uses its own default, and
 * `problem` is absent when the last look worked.
 * @typedef {{ model: string, effort?: string, problem?: string }} SidecarStatus
 */

/** The same fields, for the output schema of an RPC contract. */
export const STATUS_PROPERTIES = /** @type {const} */ ({
  model: { type: "string" },
  effort: { type: "string" },
  problem: { type: "string" },
});

/** @param {SidecarStatus} status */
export const modelLabel = ({ model, effort }) => `${model} · ${effort ?? "default effort"}`;

/** The status as a sidebar shows it. A key without a value is absent, because an RPC contract has no
 * undefined. @param {Settings} settings @param {string} [problem] @returns {SidecarStatus} */
export function describeStatus({ model, effort }, problem) {
  return {
    model: `${model.providerID}/${model.id}`,
    ...(effort === undefined ? {} : { effort }),
    ...(problem === undefined ? {} : { problem }),
  };
}
