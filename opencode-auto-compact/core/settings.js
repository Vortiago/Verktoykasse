// The options a user writes in the OpenCode config, resolved for one model.

/** @typedef {{ min: number, share?: string }} Idle */
/** @typedef {{ input?: number, threshold: string | number, max: number, idle: Idle | false, waitForSubagents: boolean }} Settings */
/** @typedef {{ providerID: string, id: string }} ModelRef */

/** @param {ModelRef | undefined} a @param {ModelRef | undefined} b */
export const isSameModel = (a, b) => a?.providerID === b?.providerID && a?.id === b?.id;

/** @type {Settings} */
const DEFAULTS = { threshold: "70%", max: 300_000, idle: { min: 150_000 }, waitForSubagents: false };

/**
 * Reads the options once, so a mistake fails when the plugin loads and not at the end of a turn.
 * @param {Readonly<Record<string, unknown>>} options
 * @param {ReadonlySet<string>} [subscribed]
 * @returns {(model: ModelRef) => Settings}
 */
export function readSettings(options, subscribed = new Set()) {
  const { models = {}, subscriptions = {}, log, sidebar, ...general } = options;
  const base = merge(DEFAULTS, general, "options");
  const common = overrides(record(models, "models"));
  const plans = overrides(record(subscriptions, "subscriptions"));
  const all = [...common, ...plans];
  for (const { pattern, value } of all) merge(base, value, pattern);
  return (model) => {
    const rules = subscribed.has(model.providerID) ? all : common;
    const name = `${model.providerID}/${model.id}`;
    let settings = base;
    for (const { pattern, parts, value } of rules) {
      if (matches(parts, name)) settings = merge(settings, value, pattern);
    }
    return settings;
  };
}

/** @param {Record<string, unknown>} models */
function overrides(models) {
  return Object.entries(models)
    .map(([pattern, value]) => ({ pattern, parts: pattern.split("*"), value: record(value, pattern) }))
    .sort((a, b) => a.pattern.replaceAll("*", "").length - b.pattern.replaceAll("*", "").length ||
      Number(b.pattern.includes("*")) - Number(a.pattern.includes("*")));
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
 * @param {string[]} parts
 * @param {string} name
 */
export function matches(parts, name) {
  if (parts.length === 1) return name === parts[0];
  if (!name.startsWith(parts[0])) return false;
  let offset = parts[0].length;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i];
    const index = name.indexOf(part, offset);
    if (index < 0) return false;
    offset = index + part.length;
  }
  return name.slice(offset).endsWith(parts[parts.length - 1]);
}

/**
 * @param {Settings} base
 * @param {Record<string, unknown>} value
 * @param {string} where
 * @returns {Settings}
 */
function merge(base, value, where) {
  const { input = base.input, threshold = base.threshold, max = base.max, idle, waitForSubagents = base.waitForSubagents, ...unknown } = value;
  const [extra] = Object.keys(unknown);
  if (extra) throw new Error(`${where}: expected input, threshold, max, idle or waitForSubagents, got ${extra}`);
  return {
    ...(input === undefined ? {} : { input: readTokens(input, `${where}.input`) }),
    threshold: typeof threshold === "number"
      ? readTokens(threshold, `${where}.threshold`)
      : readShare(threshold, `${where}.threshold`, 'a share such as "70%" or a token count'),
    max: readTokens(max, `${where}.max`),
    idle: readIdle(idle, base.idle, where),
    waitForSubagents: readBoolean(waitForSubagents, `${where}.waitForSubagents`),
  };
}

/**
 * @param {unknown} value
 * @param {string} where
 */
function readShare(value, where, expected = 'a share such as "30%"') {
  const percent = typeof value === "string" ? Number(/^(\d+(?:\.\d+)?)%$/.exec(value)?.[1]) : NaN;
  if (percent > 0 && percent <= 100) return /** @type {string} */ (value);
  throw new Error(`${where}: expected ${expected}, got ${JSON.stringify(value)}`);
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
  const { min, share, ...unknown } = record(value, `${where}.idle`);
  const [extra] = Object.keys(unknown);
  if (extra) throw new Error(`${where}.idle: expected min or share, got ${extra}`);
  return {
    min: readTokens(min, `${where}.idle.min`),
    ...(share === undefined ? {} : { share: readShare(share, `${where}.idle.share`) }),
  };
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
