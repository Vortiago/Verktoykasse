// The options a user writes in the OpenCode config, resolved for one model.

/** @typedef {{ threshold: string | number, max: number, idle: { min: number } | false, waitForSubagents: boolean }} Settings */
/** @typedef {{ providerID: string, id: string }} ModelRef */

/** @type {Settings} */
const DEFAULTS = { threshold: "70%", max: 300_000, idle: { min: 150_000 }, waitForSubagents: false };

/**
 * Reads the options once, so a mistake fails when the plugin loads and not at the end of a turn.
 * @param {Readonly<Record<string, unknown>>} options
 * @returns {(model: ModelRef) => Settings}
 */
export function readSettings(options) {
  const { models = {}, log, sidebar, ...general } = options;
  const base = merge(DEFAULTS, general, "options");
  const overrides = Object.entries(record(models, "models")).map(([pattern, value]) => ({
    pattern,
    value: record(value, pattern),
  }));
  for (const { pattern, value } of overrides) merge(base, value, pattern);

  // A shorter pattern is broader, so the exact model is applied last and wins.
  overrides.sort((a, b) => a.pattern.length - b.pattern.length);
  return (model) =>
    overrides
      .filter(({ pattern }) => matches(pattern, `${model.providerID}/${model.id}`))
      .reduce((settings, { pattern, value }) => merge(settings, value, pattern), base);
}

/**
 * Whether to write each compaction to the log file. One file serves every model, so this is no part of Settings.
 * @param {Readonly<Record<string, unknown>>} options
 */
export function readLog({ log = false }) {
  return readBoolean(log, "options.log");
}

/** @param {Readonly<Record<string, unknown>>} options */
export function readSidebar({ sidebar = false }) {
  return readBoolean(sidebar, "options.sidebar");
}

/**
 * @param {string} pattern
 * @param {string} name
 */
function matches(pattern, name) {
  return pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

/**
 * @param {Settings} base
 * @param {Record<string, unknown>} value
 * @param {string} where
 * @returns {Settings}
 */
function merge(base, value, where) {
  const { threshold = base.threshold, max = base.max, idle, waitForSubagents = base.waitForSubagents, ...unknown } = value;
  const [extra] = Object.keys(unknown);
  if (extra) throw new Error(`${where}: expected threshold, max, idle or waitForSubagents, got ${extra}`);
  return {
    threshold: readThreshold(threshold, where),
    max: readTokens(max, `${where}.max`),
    idle: readIdle(idle, base.idle, where),
    waitForSubagents: readBoolean(waitForSubagents, `${where}.waitForSubagents`),
  };
}

/**
 * @param {unknown} value
 * @param {string} where
 */
function readThreshold(value, where) {
  if (typeof value === "number") return readTokens(value, `${where}.threshold`);
  const percent = typeof value === "string" ? Number(/^(\d+(?:\.\d+)?)%$/.exec(value)?.[1]) : NaN;
  if (percent > 0 && percent <= 100) return /** @type {string} */ (value);
  throw new Error(`${where}.threshold: expected a share such as "70%" or a token count, got ${JSON.stringify(value)}`);
}

/**
 * @param {unknown} value
 * @param {Settings["idle"]} base
 * @param {string} where
 * @returns {Settings["idle"]}
 */
function readIdle(value, base, where) {
  if (value === undefined) return base;
  if (value === false) return false;
  if (value === true) return base || DEFAULTS.idle;
  const { min, ...unknown } = record(value, `${where}.idle`);
  const [extra] = Object.keys(unknown);
  if (extra) throw new Error(`${where}.idle: expected min, got ${extra}`);
  return { min: readTokens(min, `${where}.idle.min`) };
}

/**
 * @param {unknown} value
 * @param {string} where
 */
function readBoolean(value, where) {
  if (typeof value === "boolean") return value;
  throw new Error(`${where}: expected true or false, got ${JSON.stringify(value)}`);
}

/**
 * @param {unknown} value
 * @param {string} where
 */
function readTokens(value, where) {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  throw new Error(`${where}: expected a token count above zero, got ${JSON.stringify(value)}`);
}

/**
 * @param {unknown} value
 * @param {string} where
 */
function record(value, where) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return /** @type {Record<string, unknown>} */ (value);
  }
  throw new Error(`${where}: expected an object, got ${JSON.stringify(value)}`);
}
