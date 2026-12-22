// @ts-check
// progress — a labelled native <progress>. The browser owns the clamping, the ratio
// and the progressbar role; setValue() mutates it in place for polled data.
import { tpl, pick, fill } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";
import { applyTone } from "../../lib/tone.js";

/**
 * @param {{ value: number, max?: number,
 *   tone?: import("../../lib/tone.js").ToneName | (string & {}) | null, label?: string | null }} props
 * @returns {{ el: HTMLElement, setValue: (value: number, max?: number) => void }}
 */
function buildProgress({ value, max = 100, tone = null, label = null } = /** @type {any} */ ({})) {
  const el = /** @type {HTMLElement} */ (tpl("tpl-progress").firstElementChild);
  applyTone(el, tone);
  fill(pick(el, "label"), label);

  const bar = pick(el, "bar");
  /** @param {number} value @param {number} [max] */
  const setValue = (value, max) => {
    // A bad tick counts as 0: the properties throw on NaN, and Firefox reads an
    // attribute it cannot parse as "indeterminate".
    if (max != null) bar.setAttribute("max", String(max));
    bar.setAttribute("value", String(Number.isFinite(value) ? value : 0));
  };
  setValue(value, max);
  return { el, setValue };
}

export const { warm: warmProgress, sync: createProgressSync, create: createProgress } =
  defineComponent(import.meta.url, "progress", buildProgress);
