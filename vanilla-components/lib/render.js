// canonical source: vanilla-web/render.js@f9f5004 sha256:aced000e5c8ef828e9af039b6598c79b309d90e969022b6fa1b21e147200fcb8 - @generated vendored copy, do not edit here
// @ts-check
// Canonical interaction-safe re-rendering for the vanilla-web conventions (see
// vanilla-web/SKILL.md). Copy into <app>/web/lib/render.js; extend, don't fork.
// Live DOM updates (SSE or polled) that never clobber a focused control, an open
// popover or dialog, or a text selection.
//
//   renderRegion    one region from polled data, deferred while the user is in it
//   reconcileList   a long keyed list, updated in place around the interaction
//   withTransition  a change the user made, animated, never a polled re-render
//
// The rules for choosing are in reference/interactivity.md, and the reasons behind
// the hold are in ADR 0002 and ADR 0006. This module imports nothing.

/** Per-host last signature, for the sig gate. @type {WeakMap<Element, string>} */
const _regionSig = new WeakMap();

/** @param {Element} el — true for controls that hold live interaction state. */
function _isInteractive(el) {
  const tag = el.tagName;
  return (
    tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA" ||
    /** @type {HTMLElement} */ (el).isContentEditable === true
  );
}

/** The shared "asked, and there is no selection" answer, so an idle pass allocates
 * nothing. @type {Range[]} */
const _NO_RANGES = [];

/** The live selection's ranges for the current synchronous pass, or undefined
 * before the pass has asked. @type {Range[] | undefined} */
let _passRanges;

/** Hoisted, so no pass builds a closure to schedule. */
const _clearPass = () => { _passRanges = undefined; };

/** The selection's ranges, read once per synchronous pass: each read of `Selection`
 * forces a layout in Blink (#83, ADR 0006). A microtask ends the pass. It holds the
 * ranges and not the `Selection`, because a Range forces no layout and follows the
 * mutations of the pass.
 * @returns {Range[]} */
function _selectionRanges() {
  if (_passRanges) return _passRanges;
  const sel = document.getSelection();
  /** @type {Range[]} */ let ranges = _NO_RANGES;
  if (sel && !sel.isCollapsed) { // not collapsed implies rangeCount >= 1
    ranges = [];
    for (let i = 0, n = sel.rangeCount; i < n; i++) ranges.push(sel.getRangeAt(i)); // each rangeCount read is a layout
  }
  _passRanges = ranges;
  queueMicrotask(_clearPass);
  return ranges;
}

/** True while a text selection touches `host`: starts, ends or lies in it, or spans
 * it with neither end inside (⌘A). Rebuilding such a node destroys the selection.
 * It is the narrower question, not the cheaper one: use it only for a text-only
 * updater, and `heldInside` for a host that can hold focus or an overlay.
 * @param {Element} host */
export function selectionInside(host) {
  // Indexed, not `.some`: no closure per host per pass.
  const ranges = _selectionRanges();
  for (let i = 0; i < ranges.length; i++) {
    if (ranges[i].intersectsNode(host)) return true;
  }
  return false;
}

/** @typedef {{ kind: "focus" } | { kind: "overlay", overlay: Element } | { kind: "selection" }} HoldCause */

/** Why `host` is held, or null. The only definition of the hold (ADR 0002):
 * renderRegion arms a flush by cause, and `heldInside` is the boolean face. The
 * selection comes last, because it is the one read that costs a layout.
 * @param {Element} host @returns {HoldCause | null} */
function _holdCause(host) {
  const active = document.activeElement;
  if (active && active !== document.body && host.contains(active) && _isInteractive(active)) return { kind: "focus" };
  const overlay = host.querySelector(":popover-open, dialog[open]");
  if (overlay) return { kind: "overlay", overlay };
  if (selectionInside(host)) return { kind: "selection" };
  return null;
}

/** True while the user is in `host`: a control has focus, a popover or <dialog> is
 * open, or a text selection touches it. For a host renderRegion does not render,
 * such as a reconcileList target. Ask many hosts in one synchronous pass, because
 * an `await` between them costs a new selection read.
 *
 *   if (heldInside(listHost)) { retryNextTick = true; return; }
 *   reconcileList(listHost, items, keyOf, create, update);
 *
 * @param {Element} host */
export function heldInside(host) {
  return _holdCause(host) !== null;
}

/** @typedef {{ build: () => Node, sig?: string, controller: AbortController }} PendingSwap */
/** The one deferred swap per host, latest wins: a later held call replaces `build`
 * and `sig`, and keeps the listeners. Aborting `controller` detaches them all.
 * @type {WeakMap<Element, PendingSwap>} */
const _pendingFlush = new WeakMap();

/** Forget the pending swap for `host`, and detach its listeners.
 * @param {Element} host */
function _dropPending(host) {
  _pendingFlush.get(host)?.controller.abort();
  _pendingFlush.delete(host);
}

/** Land the pending swap through renderRegion, whose guards defer it again if a new
 * interaction has started. A host that left the document drops it instead.
 * @param {Element} host */
function _flushRegion(host) {
  const pending = _pendingFlush.get(host);
  if (!pending) return;
  _dropPending(host); // before the render, which can arm a new entry
  if (!host.isConnected) return;
  renderRegion(host, pending.build, { sig: pending.sig });
}

/** Keep the latest held build for `host`, and call `arm` only when no listener
 * waits yet. The swap then lands when the interaction ends, not on the next tick.
 * @param {Element} host @param {() => Node} build @param {string | undefined} sig
 * @param {(signal: AbortSignal) => void} arm - attach the listeners that see this hold end */
function _deferSwap(host, build, sig, arm) {
  const existing = _pendingFlush.get(host);
  if (existing) { existing.build = build; existing.sig = sig; return; }
  const controller = new AbortController();
  _pendingFlush.set(host, { build, sig, controller });
  arm(controller.signal);
}

/** Swap `host`'s children for `build()`, unless `sig` is unchanged or the user is in
 * `host` (see heldInside). A held swap lands the moment the interaction ends, with
 * the latest build. `build` runs only on a swap, so a skipped tick is cheap.
 * @param {Element} host
 * @param {() => Node} build
 * @param {{ sig?: string, force?: boolean, defer?: boolean }} [opts]
 *   sig - a cheap string of exactly what the region renders. Give a value that ticks
 *     fast its own region.
 *   force - swap now, whatever the user is doing.
 *   defer - false reports the hold and arms nothing, for a caller with its own retry.
 *     Keep such a host on renderRegion: only this call drops an earlier self-flush.
 * @returns {boolean} true when a swap is owed, so `while (held) retry` ends. A swap
 *   and an unchanged `sig` both return false. Act on it only under `defer: false`. */
export function renderRegion(host, build, opts = {}) {
  // Every path drops the host's pending swap, except the held one that owns it.
  // Any other path would leave a build older than the DOM armed (ADR 0002).
  if (!opts.force) {
    // Before the hold: an unchanged sig proves the DOM is current, so nothing is
    // owed, and a held host keeps no closure for a no-op.
    if (opts.sig != null && _regionSig.get(host) === opts.sig) { _dropPending(host); return false; }
    const cause = _holdCause(host);
    // One `return true` for every cause, so a new kind without an arm below still
    // holds. It then waits for the next call, because nothing flushes it.
    if (cause) {
      if (opts.defer === false) { _dropPending(host); return true; }
      if (cause.kind === "focus") {
        _deferSwap(host, build, opts.sig, (signal) =>
          // `activeElement` is <body> during focusout, so ask `relatedTarget` (#72).
          // Any target inside the host holds, not only a control: a swap on mousedown
          // removes a <button> before its click. Not `once`: focus can move inside.
          host.addEventListener("focusout", (e) => {
            const next = /** @type {Element | null} */ (/** @type {FocusEvent} */ (e).relatedTarget);
            if (next && host.contains(next)) return;
            _flushRegion(host);
          }, { signal }));
      } else if (cause.kind === "overlay") {
        const { overlay } = cause;
        _deferSwap(host, build, opts.sig, (signal) => {
          overlay.addEventListener("toggle", () => _flushRegion(host), { signal, once: true });
          overlay.addEventListener("close", () => _flushRegion(host), { signal, once: true }); // dialog only
          // An overlay removed while open fires neither event. The guard is for the
          // node tests, which have no MutationObserver.
          if (typeof MutationObserver !== "undefined") {
            const mo = new MutationObserver(() => { if (!overlay.isConnected) _flushRegion(host); });
            mo.observe(host, { childList: true, subtree: true });
            signal.addEventListener("abort", () => mo.disconnect(), { once: true });
          }
        });
      } else if (cause.kind === "selection") {
        _deferSwap(host, build, opts.sig, (signal) =>
          // Fires on every step of a drag, so it listens only while a swap is owed,
          // and flushes only once the selection has left the host.
          document.addEventListener("selectionchange", () => {
            if (!selectionInside(host)) _flushRegion(host);
          }, { signal }));
      }
      return true;
    }
  }
  _dropPending(host);
  if (opts.sig != null) _regionSig.set(host, opts.sig);
  host.replaceChildren(build());
  return false;
}

/** Forget `host`'s recorded sig, so the next renderRegion call rebuilds it. For a
 * change the sig cannot see, such as a lazy body that landed. Unlike `force: true`,
 * the rebuild still waits for the user.
 * @param {Element} host */
export function markRegionStale(host) {
  _regionSig.delete(host);
}

/** Per-node reconcile key, set on nodes reconcileList creates. @type {WeakMap<Element, string>} */
const _reconcileKey = new WeakMap();

/** Match `host`'s children to `items` by key, in place. A surviving row moves with
 * `moveBefore()`, which keeps its focus, selection, scroll and animations. Without
 * it (Safari) the row moves with `insertBefore` and loses them. The children must
 * be reconcileList's alone, with no stray text nodes.
 *
 *   reconcileList(rowsHost, sessions, (s) => s.id,
 *     (s) => buildRow(s),                // create: a fresh row for a new key
 *     (node, s) => fillRow(node, s));    // update: mutate an existing row in place
 *
 * @template T
 * @param {Element} host
 * @param {T[]} items - desired contents, in order
 * @param {(item: T) => string} keyOf - stable identity per item
 * @param {(item: T) => Element} create - build a node for a not-yet-present key
 * @param {(node: Element, item: T) => void} [update] - update an existing node in place */
export function reconcileList(host, items, keyOf, create, update) {
  /** @type {Map<string, Element>} */
  const prev = new Map();
  for (const n of host.children) {
    const k = _reconcileKey.get(n);
    if (k !== undefined) prev.set(k, n);
  }
  let cursor = host.firstElementChild;
  for (const item of items) {
    const k = String(keyOf(item));
    let node = prev.get(k);
    if (node) {
      prev.delete(k);
      if (update) update(node, item);
    } else {
      node = create(item);
      _reconcileKey.set(node, k);
    }
    if (node === cursor) {
      cursor = cursor.nextElementSibling; // already in place
    } else if (node.parentNode === host && host.moveBefore) {
      host.moveBefore(node, cursor);
    } else {
      host.insertBefore(node, cursor);
    }
  }
  for (const n of prev.values()) n.remove(); // drop keys no longer present
}

/** Animate a change the user made (a tab, a detail, a sort) with a View Transition.
 * Never wrap a polled re-render: a new transition skips the one in flight. `update`
 * can run after this call returns, so read the new DOM once `.finished` settles.
 * Style it in CSS with `::view-transition-*`. shell.css handles reduced motion.
 *
 *   btn.addEventListener("click", () => withTransition(() =>
 *     renderRegion(panel, () => detailView(id), { force: true })), { signal });
 *
 * @param {() => void} update - the DOM mutation to animate, called exactly once
 * @returns {{ finished: Promise<unknown> }} the transition — await `.finished` */
export function withTransition(update) {
  // A hidden document cannot animate, and a tab opened in the background mounts its
  // first view then. So it updates in place, as an engine without the API does.
  if (typeof document.startViewTransition === "function" && document.visibilityState !== "hidden") {
    const transition = document.startViewTransition(update);
    // A skipped transition still runs `update`, so its rejection is not an error.
    transition.ready?.catch(() => {});
    return transition;
  }
  update();
  return { finished: Promise.resolve() };
}
