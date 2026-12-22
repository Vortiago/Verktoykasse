// @ts-check
// App-bar — top bar with brand, a hash-routed nav, and an actions slot.
// Routing convention (not coupling): nav items render <a href="#/<id>">; the app
// keeps its own hashchange loop and calls setCurrent(id) to mark the active tab.
import { tpl, pick, fill } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";
import { warmChip, createChipSync } from "../chip/chip.js";

/** @typedef {{ text: string, tone?: import("../chip/chip.js").ChipTone | (string & {}) }} NavChip */
/** @typedef {{ id: string, label: string, accent?: string, chip?: NavChip }} NavItem */

/**
 * @param {{ brand: { logo?: string, title: string, tagline?: string },
 *   items: NavItem[], current?: string | null, onSelect?: (id: string) => void }} props
 *   brand - logo (emoji/char), title, optional tagline.
 *   items - nav tabs; each renders `<a href="#/<id>">`, optional per-tab `accent`
 *     and a trailing `chip` badge (composes the chip component).
 *   current - id of the active tab.
 *   onSelect - optional click callback (routing is native via the anchors).
 * @param {AbortSignal} [signal] - required only when `onSelect` is given.
 * @returns {{ el: HTMLElement, actionsEl: HTMLElement, setCurrent: (id: string) => void }}
 */
function buildAppBar({ brand, items, current = null, onSelect } = /** @type {any} */ ({}), signal) {
  const el = /** @type {HTMLElement} */ (tpl("tpl-app-bar").firstElementChild);

  fill(pick(el, "logo"), brand.logo);
  pick(el, "title").textContent = brand.title;
  fill(pick(el, "tagline"), brand.tagline);

  const nav = pick(el, "nav");
  /** @type {Map<string, HTMLAnchorElement>} */
  const tabs = new Map();
  for (const item of items) {
    const node = tpl("tpl-app-bar-item");
    const a = /** @type {HTMLAnchorElement} */ (pick(node, "link"));
    a.textContent = item.label;
    a.href = `#/${item.id}`;
    if (item.accent) a.style.setProperty("--tab-accent", item.accent);
    if (item.chip) a.append(createChipSync(item.chip).el);
    if (onSelect) a.addEventListener("click", () => onSelect(item.id), { signal });
    tabs.set(item.id, a);
    nav.append(node);
  }

  const setCurrent = (/** @type {string} */ id) => {
    for (const [tid, a] of tabs) a.ariaCurrent = tid === id ? "page" : null;
  };
  if (current != null) setCurrent(current);

  return { el, actionsEl: pick(el, "actions"), setCurrent };
}

// composes chip: warmAppBar() readies the chip template too, so the per-item
// badge (createChipSync) builds synchronously.
export const { warm: warmAppBar, sync: createAppBarSync, create: createAppBar } =
  defineComponent(import.meta.url, "app-bar", buildAppBar, [warmChip]);
