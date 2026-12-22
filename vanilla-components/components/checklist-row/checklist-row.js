// @ts-check
// checklist-row: a done or undone item. The box is a read-only native checkbox, so
// a screen reader hears the state, and the CSS follows `:checked`. The row owns no
// button: one elsewhere on the page sends `--toggle` to an id the caller sets on `el`
// (Chrome/Edge ≥135), and `onToggle` reports the new state to the JS that built it.
import { tpl, pick } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";

/** @typedef {{ text: string, done?: boolean, onToggle?: (done: boolean) => void }} ChecklistRowProps */
/** @typedef {{ el: HTMLElement, setDone: (done: boolean) => void }} ChecklistRowHandle */

/** Synchronous build - requires warmChecklistRow() to have resolved (else tpl() throws).
 * Use inside a renderRegion rebuild after warming once at mount.
 *   text - the item label.
 *   done - whether the item is checked.
 *   onToggle - fires with the new done state when a `--toggle` command lands.
 * @param {ChecklistRowProps} props
 * @param {AbortSignal} [signal] - required only if a caller wires a `--toggle` command button.
 * @returns {ChecklistRowHandle} */
function buildChecklistRow({ text, done = false, onToggle } = /** @type {any} */ ({}), signal) {
  const el = /** @type {HTMLElement} */ (tpl("tpl-checklist-row").firstElementChild);
  pick(el, "text").textContent = text;
  const box = /** @type {HTMLInputElement} */ (pick(el, "box"));
  const setDone = (/** @type {boolean} */ next) => { box.checked = next; };
  setDone(done);

  el.addEventListener("command", (e) => {
    if (/** @type {CommandEvent} */ (e).command !== "--toggle") return;
    setDone(!box.checked);
    onToggle?.(box.checked);
  }, { signal });

  return { el, setDone };
}

export const { warm: warmChecklistRow, sync: createChecklistRowSync, create: createChecklistRow } =
  defineComponent(import.meta.url, "checklist-row", buildChecklistRow);
