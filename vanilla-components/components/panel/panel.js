// @ts-check
// panel: a bordered, elevated surface with an optional header and a body. Given
// `collapsed`, it is a native <details> with the head as its <summary>, so the
// keyboard, find-in-page and a screen reader all know the state. A `--toggle`
// command on the root lets a button elsewhere drive it (Chrome/Edge ≥135).
import { tpl, pick, fill } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";

/** @typedef {{ head?: string | Node | null, body?: string | Node | null, fill?: boolean, collapsed?: boolean }} PanelProps */
/** @typedef {{ el: HTMLElement, headEl: HTMLElement, bodyEl: HTMLElement, setCollapsed: (collapsed: boolean) => void }} PanelHandle */

/** Synchronous build: needs warmPanel() to have resolved, else tpl() throws.
 *   collapsed - true or false makes the panel collapsible, and then it needs a `head`.
 * @param {PanelProps} [props]
 * @param {AbortSignal} [signal] - optional; the listener dies with the node regardless.
 * @returns {PanelHandle} */
function buildPanel({ head = null, body = null, fill: isFill = false, collapsed } = {}, signal) {
  const details = collapsed === undefined ? null
    : /** @type {HTMLDetailsElement} */ (tpl("tpl-panel-collapsible").firstElementChild);
  const el = details ?? /** @type {HTMLElement} */ (tpl("tpl-panel").firstElementChild);
  if (isFill) el.classList.add("is-fill");
  const headEl = pick(el, "head");
  const bodyEl = pick(el, "body");
  fill(headEl, head);
  fill(bodyEl, body);

  if (details) {
    details.open = !collapsed;
    details.addEventListener("command", (e) => {
      if (/** @type {CommandEvent} */ (e).command === "--toggle") details.open = !details.open;
    }, { signal });
  }
  const setCollapsed = (/** @type {boolean} */ next) => {
    if (!details) throw new TypeError("setCollapsed needs a panel built with `collapsed`");
    details.open = !next;
  };

  return { el, headEl, bodyEl, setCollapsed };
}

export const { warm: warmPanel, sync: createPanelSync, create: createPanel } =
  defineComponent(import.meta.url, "panel", buildPanel);
