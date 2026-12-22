// @ts-check
// Tooltip — a hover/focus card tethered to a trigger element. The tip rides the
// top layer as a "hint" popover (falling back to "manual" where unsupported);
// CSS Anchor Positioning (tooltip.css) does the placement and the edge-flip, against
// the implicit anchor that showPopover({ source }) sets. No coordinate math, no names.
// Shows on the trigger's hover/focus — hand-wired listeners, not yet Interest
// Invokers (`interestfor`): that would delete these triggers declaratively too,
// but it's still experimental (watch, don't adopt yet).
import { tpl } from "../../lib/templates.js";
import { defineComponent } from "../../lib/component.js";

/**
 * @param {HTMLElement} trigger - the tip anchors to this element and shows on its hover/focus.
 * @param {{ content?: string | Node | null, className?: string }} [opts] - body + per-use class.
 * @param {AbortSignal} [signal] - aborting disposes the tooltip (removes tip + listeners).
 * @returns {{ el: HTMLElement, setContent: (content: string | Node) => void, show: () => void, hide: () => void, dispose: () => void }}
 */
function buildTooltip(trigger, { content = null, className = "" } = {}, signal) {
  const el = /** @type {HTMLElement} */ (tpl("tpl-tooltip").firstElementChild);
  // "hint" stacks over an open `auto` popover (a menu) without closing it. An
  // unsupported value does not stick, so reading it back is the feature-detect.
  el.popover = "hint";
  if (el.popover !== "hint") el.popover = "manual";
  if (className) el.className = (el.className + " " + className).trim();

  /** @param {string | Node | null} c */
  const setContent = (c) => {
    if (c == null) return;
    if (typeof c === "string") el.textContent = c;
    else el.replaceChildren(c); // static-render
  };
  setContent(content);

  document.body.appendChild(el);
  // Element reflection, so the tip needs no id and the trigger keeps its own descriptions.
  trigger.ariaDescribedByElements = [...(trigger.ariaDescribedByElements ?? []), el];

  // `source` makes the trigger the implicit anchor. A named anchor would sit on the
  // trigger's style, where a menu on the same trigger overwrites it.
  const popover = /** @type {{ showPopover(options: { source: HTMLElement }): void }} */ (el);
  const show = () => { if (!el.matches(":popover-open")) popover.showPopover({ source: trigger }); };
  const hide = () => { if (el.matches(":popover-open")) el.hidePopover(); };
  // A closing menu hands focus back to its trigger mid-close, when showing another
  // popover throws, so this waits a task. :focus-visible leaves out the mouse.
  const showOnceFocusSettles = () => setTimeout(() => {
    if (el.isConnected && trigger.matches(":focus-visible")) show();
  });
  trigger.addEventListener("pointerenter", show, { signal });
  trigger.addEventListener("focus", showOnceFocusSettles, { signal });
  trigger.addEventListener("pointerleave", hide, { signal });
  trigger.addEventListener("blur", hide, { signal });

  const dispose = () => {
    el.remove(); // disconnecting force-hides an open popover, per spec
    trigger.ariaDescribedByElements = (trigger.ariaDescribedByElements ?? []).filter((d) => d !== el);
  };
  signal?.addEventListener("abort", dispose, { once: true });

  return { el, setContent, show, hide, dispose };
}

export const { warm: warmTooltip, sync: createTooltipSync, create: createTooltip } =
  defineComponent(import.meta.url, "tooltip", buildTooltip);
