// @ts-check
// list-row — a leading · title+meta · trailing row. Becomes an <a> when `href`
// is set (real link semantics), a <button> when `onSelect` is set, else a <div>.
import { tpl, pick, fill, retag } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";

/**
 * @param {{ title: string, meta?: string | null,
 *   leading?: string | Node | null, trailing?: string | Node | null,
 *   href?: string | null, onSelect?: () => void }} props
 *   leading/trailing take a string or a Node (drop in an avatar/chip/button).
 * @param {AbortSignal} [signal] - required only when `onSelect` is given.
 * @returns {{ el: HTMLElement, setTitle: (title: string) => void, setMeta: (meta: string | null) => void }}
 */
function buildListRow({ title, meta = null, leading = null, trailing = null, href = null, onSelect } = /** @type {any} */ ({}), signal) {
  /** @type {HTMLElement} */
  let el = /** @type {HTMLElement} */ (tpl("tpl-list-row").firstElementChild);
  if (href != null) {
    const link = retag(el, "a");
    link.href = href;
    el = link;
  } else if (onSelect) {
    el = retag(el, "button");
  }

  const titleEl = pick(el, "title");
  titleEl.textContent = title;
  const metaEl = pick(el, "meta");
  fill(metaEl, meta);
  fill(pick(el, "leading"), leading);
  fill(pick(el, "trailing"), trailing);

  // onSelect wires a click only when there's no href — an href already navigates,
  // so attaching onSelect to the <a> too would both fire the handler AND navigate.
  if (onSelect && href == null) el.addEventListener("click", () => onSelect(), { signal });

  return {
    el,
    setTitle: (t) => { titleEl.textContent = t; },
    setMeta: (m) => fill(metaEl, m),
  };
}

export const { warm: warmListRow, sync: createListRowSync, create: createListRow } =
  defineComponent(import.meta.url, "list-row", buildListRow);
