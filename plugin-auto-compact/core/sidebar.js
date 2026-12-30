// Format the current session and the compaction limits for each model in the terminal.
import { IDLE_SHARE } from "./limits.js";

/** @typedef {{ label: string, value: string, progress?: number }} Row */
/** @typedef {{ auto?: boolean, buffer?: number | string }} Native */
/** @typedef {{ window?: number, limit?: number, size?: number, min?: number, lifetime?: number, idleAt?: number, compacting?: boolean }} Status */
/** @typedef {import("./settings.js").ModelRef} ModelRef */
/** @typedef {ModelRef & { name?: string, account?: string, window?: number, limit: number, min?: number, lifetime?: number, waitForSubagents: boolean }} ModelLimits */

/** OpenCode's calculateCeiling reserves at least 16k when the window can hold twice that.
 * @param {number} window
 * @param {Native} native
 */
export function midTurn(window, { auto, buffer }) {
  if (auto === false || !window) return;
  const reserve = typeof buffer === "string" ? Math.round(window * parseFloat(buffer) / 100) : buffer;
  if (reserve !== undefined && reserve < window) return window - reserve;
  const minimum = 16_000;
  return window - Math.max(Math.floor(window * 0.15), window >= 2 * minimum ? minimum : 0);
}

/** @param {number | undefined} count */
function tokens(count) {
  if (count === undefined) return "—";
  if (count >= 1_000_000 && count % 1_000_000 === 0) return `${count / 1_000_000}M`;
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(Math.ceil(count));
}

/**
 * @param {string} label
 * @param {number | undefined} limit
 * @param {number | undefined} size
 * @param {string} [prefix]
 * @returns {Row}
 */
function remaining(label, limit, size, prefix = "") {
  if (!limit || size === undefined) return { label, value: "—" };
  const value = size < limit ? `${prefix}${tokens(limit - size)} left` : "Reached";
  return { label, value, progress: Math.min(1, size / limit) };
}

/** @param {number} ms */
function duration(ms) {
  const seconds = Math.ceil(ms / 1000);
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** The dialog must distinguish limits less than 1k apart. @param {number | undefined} count */
function exactTokens(count) {
  return count && count >= 1000 && count % 1000 ? `${count / 1000}k` : tokens(count);
}

/** @type {Record<string, (model: ModelLimits, native: Native) => string>} */
const MODEL_FIELDS = {
  Input: ({ window }) => exactTokens(window),
  Automatic: ({ limit }) => exactTokens(limit),
  "Safety net": ({ window }, native) => native.auto === false ? "Off" : exactTokens(midTurn(window ?? 0, native)),
  "Idle min": ({ min }) => min === undefined ? "Off" : exactTokens(min),
  Check: ({ min, lifetime }) => min === undefined ? "Off" : lifetime ? duration(lifetime * IDLE_SHARE) : "—",
  "Cache TTL": ({ lifetime }) => lifetime ? duration(lifetime) : "Unknown",
};

/** @param {ModelLimits} model */
function displayKey(model) {
  return `${model.providerID}/${model.name || model.id}`;
}

/**
 * Keep variants together only when every limit and the subagent rule agree.
 * @param {ModelLimits[]} models
 * @param {ModelRef | undefined} selected
 * @param {Native} native
 */
export function modelGroups(models, selected, native) {
  /** @param {ModelRef} model */
  function order(model) {
    if (model.providerID !== selected?.providerID) return 2;
    return model.id === selected.id ? 0 : 1;
  }
  const sorted = models.toSorted((a, b) => order(a) - order(b) || a.providerID.localeCompare(b.providerID));
  const byName = Map.groupBy(models, displayKey);
  const groups = Map.groupBy(sorted, model => JSON.stringify([
    model.providerID, model.account, model.window, model.limit, model.min, model.lifetime, model.waitForSubagents,
  ]));
  return Array.from(groups.values(), group => {
    const first = group[0];
    const names = group.map(model => {
      if (!model.name || model.name === model.id) return model.id;
      return byName.get(displayKey(model))?.length === 1 ? model.name : `${model.name} (${model.id})`;
    });
    return {
      provider: first.account ? `${first.providerID} · ${first.account}` : first.providerID,
      current: order(first) === 0 ? names.shift() : undefined,
      names,
      waitForSubagents: first.waitForSubagents,
      values: Object.values(MODEL_FIELDS).map(format => format(first, native)),
    };
  });
}

/**
 * @param {ReturnType<typeof modelGroups>} groups
 * @param {number} width
 */
export function modelColumns(groups, width) {
  const headings = Object.keys(MODEL_FIELDS);
  const widths = headings.map((heading, i) =>
    groups.reduce((size, group) => Math.max(size, group.values[i].length), heading.length));
  /** @param {string[]} values */
  function columns(values) {
    return values.map((value, i) => ` ${value.padStart(widths[i])}`).join("");
  }
  const labels = columns(headings);
  const providerWidth = width - labels.length;
  const minimumProviderWidth = 24; // Enough for “anthropic · Subscription”.
  if (providerWidth >= minimumProviderWidth) {
    return { providerWidth, header: "Provider".padEnd(providerWidth) + labels, format: columns };
  }
  /** @param {string[]} values */
  function stacked(values) {
    return values.map((value, i) => `${headings[i]} ${value}`).join(" · ");
  }
  return { providerWidth: 0, header: "", format: stacked };
}

/**
 * @param {Status} state
 * @param {boolean} working
 * @param {number} now
 * @returns {Row}
 */
function idle(state, working, now) {
  const label = "Idle";
  if (state.compacting) return { label, value: "Compacting…" };
  if (state.min === undefined) return { label, value: "Off" };
  if (!state.lifetime) return { label, value: "No cache TTL" };
  if (working) return { label, value: "Working" };
  if (state.idleAt) {
    const left = state.idleAt - now;
    if (left <= 0) return { label, value: "Checking…" };
    const value = left >= 60_000 ? `${Math.ceil(left / 60_000)}m` : duration(left);
    return { label, value, progress: Math.max(0, 1 - left / (state.lifetime * IDLE_SHARE)) };
  }
  if (state.size === undefined) return { label, value: `From ${tokens(state.min)}` };
  return { label, value: state.size < state.min ? `Below ${tokens(state.min)}` : "Not scheduled" };
}

/**
 * @param {Status} state
 * @param {Native} native
 * @param {boolean} working
 * @param {number} now
 * @returns {Row[]}
 */
export function rows(state, native, working, now) {
  const { size, window, limit, lifetime } = state;
  const ceiling = midTurn(window ?? 0, native);
  return [
    remaining("Automatic", limit, size),
    native.auto === false ? { label: "Safety net", value: "Off" } : remaining("Safety net", ceiling, size, "~"),
    idle(state, working, now),
    { label: "Current Cache TTL", value: lifetime ? duration(lifetime) : "Unknown" },
  ];
}
