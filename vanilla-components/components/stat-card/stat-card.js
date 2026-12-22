// @ts-check
// Stat-card — a labeled hero number with optional unit + hint, plus an in-place
// update() so polled values mutate without a DOM swap (the canonical example).
import { tpl, pick, fill, retag } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";
import { applyTone } from "../../lib/tone.js";

/**
 * @param {{ label: string, value: string | number, unit?: string | null,
 *   hint?: string | null, tone?: import("../../lib/tone.js").ToneName | (string & {}) | null, onSelect?: () => void }} props
 * @param {AbortSignal} [signal] - required only when `onSelect` is given.
 * @returns {{ el: HTMLElement,
 *   update: (value: string | number, hint?: string | null) => void }}
 */
function buildStatCard(
  { label, value, unit = null, hint = null, tone = null, onSelect } = /** @type {any} */ ({}),
  signal,
) {
  let el = /** @type {HTMLElement} */ (tpl("tpl-stat-card").firstElementChild);
  if (onSelect) {
    el = retag(el, "button"); // focus, Enter and Space come with the tag
    el.addEventListener("click", onSelect, { signal });
  }
  pick(el, "label").textContent = label;

  const numEl = pick(el, "value");
  numEl.textContent = String(value);

  fill(pick(el, "unit"), unit);
  const hintEl = pick(el, "hint");
  fill(hintEl, hint);
  applyTone(el, tone);

  return {
    el,
    update(value, hint = null) {
      numEl.textContent = String(value);
      if (hint != null) fill(hintEl, hint); // a value-only tick keeps the hint
    },
  };
}

export const { warm: warmStatCard, sync: createStatCardSync, create: createStatCard } =
  defineComponent(import.meta.url, "stat-card", buildStatCard);
