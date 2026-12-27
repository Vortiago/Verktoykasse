// When a session is large enough to compact, and how long its prompt cache lasts.

/** @typedef {import("./settings.js").Settings} Settings */
/** @typedef {{ context: number, input?: number }} Window */

const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Leave the last tenth of the cache lifetime for the compaction request. */
export const IDLE_SHARE = 0.9;

/**
 * What each provider keeps when a request names no lifetime. OpenAI promises 30 minutes from
 * GPT-5.6. A provider that is not here has an unknown lifetime.
 * @type {Record<string, number>}
 */
const DEFAULT_LIFETIME_MS = { anthropic: 5 * UNIT_MS.m, openai: 30 * UNIT_MS.m };

/**
 * The size that starts a compaction at the end of a turn.
 * @param {Window} window
 * @param {Settings} settings
 */
export function turnEndLimit(window, { threshold, max }) {
  if (typeof threshold === "number") return Math.min(threshold, max);
  // A model without a context limit reports 0.
  const size = Math.min(window.context || Infinity, window.input || Infinity);
  return Math.min((size * Number.parseFloat(threshold)) / 100, max);
}

/**
 * Nothing for a provider whose lifetime is unknown: a guess would compact a session whose cache
 * still works, or one whose cache is already gone.
 * @param {string} providerID
 * @param {string | undefined} ttl the `cache.ttl` setting of the model
 * @returns {number | undefined}
 */
export function cacheLifetime(providerID, ttl) {
  const [, count, unit] = /^([\d.]+)(ms|s|m|h|d)$/.exec(ttl ?? "") ?? [];
  if (!count) return DEFAULT_LIFETIME_MS[providerID];
  return Number(count) * UNIT_MS[/** @type {keyof typeof UNIT_MS} */ (unit)];
}
