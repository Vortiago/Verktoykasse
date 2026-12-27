// @ts-check
// empty-state — a centered icon + title + detail placeholder.
import { tpl, pick, fill } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";

/**
 * @param {{ icon?: string | null, title: string, detail?: string | null }} props
 * @returns {{ el: HTMLElement }}
 */
function buildEmptyState({ icon = null, title, detail = null } = /** @type {any} */ ({})) {
  const el = /** @type {HTMLElement} */ (tpl("tpl-empty-state").firstElementChild);
  fill(pick(el, "icon"), icon);
  pick(el, "title").textContent = title;
  fill(pick(el, "detail"), detail);
  return { el };
}

export const { warm: warmEmptyState, sync: createEmptyStateSync, create: createEmptyState } =
  defineComponent(import.meta.url, "empty-state", buildEmptyState);
