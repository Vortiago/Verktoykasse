// @ts-check
// Canonical app shell for the vanilla-web conventions (see SKILL.md).
// Copy to <app>/web/shell.js and adapt imports + boot data. Owns three things:
//   1. routing    — the URL path ("/<view-id>") is the source of truth: the
//                   Navigation API turns a link to a view into a swap, so
//                   views are deep-linkable and the back button works. The
//                   host must answer a view path with index.html, as serve.mjs
//                   does (reference/deploy.md §4);
//   2. lifecycle  — one AbortController per mount; views attach every
//                   listener/fetch/timer through helpers.signal, the shell
//                   aborts it on switch — nothing can be left behind;
//   3. transitions — swaps run inside document.startViewTransition when
//                   available (crossfade for free; plain swap elsewhere).
//
// Error containment (#53): mount() runs in a try/catch. A throw aborts the
// fresh controller (releasing whatever the partial mount opened), resets
// currentView to null (so the nav link that just failed is no longer a no-op
// — clicking it again retries instead of switchView's early-return treating
// the failed view as "already current"), and paints a minimal textContent-only
// fallback into the stage. The error still reaches wireErrorBar/console via
// window.reportError — containment, not silence.
//
// Abort semantics (#61): a mount that throws because ITS OWN signal was
// aborted (a fast second navigation cancelling the first) is normal shutdown,
// not a failure — the catch returns before touching currentView or painting
// anything. An AbortError escaping mount is expected; see chrome.js'
// wireErrorBar for the matching filter on the global error/unhandledrejection
// hooks.

import { views } from "./views/registry.js";
import { loadCSS, every } from "./lib/templates.js";
import { withTransition } from "./lib/render.js";
import { wireTheme, wireErrorBar } from "./lib/chrome.js";

const stage = /** @type {HTMLElement} */ (document.getElementById("stage"));

/** @typedef {{ id: string, mount(container: HTMLElement, data: unknown, helpers: Helpers): void | Promise<void>, unmount(): void }} View */
/** @typedef {{ loadCSS: typeof loadCSS, every: typeof every, signal: AbortSignal }} Helpers */

/** The fields the router reads. TypeScript 5's lib.dom has no Navigation API.
 * @typedef {{ canIntercept: boolean, hashChange: boolean, downloadRequest: string | null,
 *   formData: FormData | null, navigationType: "push" | "replace" | "reload" | "traverse",
 *   destination: { url: string },
 *   intercept(options: { handler: () => Promise<void>, focusReset: "manual" }): void }} NavigateEventLike */

/** @type {View | null} */ let currentView = null;
/** @type {AbortController | null} */ let currentController = null;
// The view the URL asks for. A swap that is no longer the target does nothing, so
// a slow import cannot replace the view the user went to after it.
let targetId = "";
// True once the first switchView() has completed (success or failure) — gates
// the document.title rewrite so the boot view keeps the server-rendered title
// until the user actually navigates (#60).
let hasSwitchedOnce = false;
// Captured once at boot, before any switch can overwrite it.
const APP_NAME = document.title;

/** App-wide data handed to every mount — fetch once at boot, or leave null
 * and let views fetch their own. @type {unknown} */
const appData = null;

// Where the app is mounted: index.html's <base href>. Read once, because without
// a <base> it would follow the current path.
const ROOT = new URL("./", document.baseURI);

/** @param {string} id */
const viewUrl = (id) => new URL(`./${id}`, ROOT);

/** The view a URL shows (the app root shows the first one), or null when the URL
 * is not a view: a file, another site.
 * @param {{ origin: string, pathname: string }} url - a URL, a link or `location`
 * @returns {string | null} */
function viewIdFrom({ origin, pathname }) {
  if (origin !== ROOT.origin) return null;
  if (pathname === ROOT.pathname) return views[0].id;
  const path = pathname.replace(/\/$/, "");
  return views.find((v) => viewUrl(v.id).pathname === path)?.id ?? null;
}

/** Move focus to the stage after a swap (success or failure) — screen readers
 * announce from the top (#60). It does not scroll: the browser resets or
 * restores the scroll position itself when the navigation finishes. */
function focusStage() {
  stage.tabIndex = -1;
  stage.focus({ preventScroll: true });
}

/** Minimal, textContent-only fallback painted into the stage when mount()
 * throws (#53) — no HTML strings, every node built and text-set directly.
 * The retry link is just the URL of the SAME view: with currentView reset to
 * null, switchView(id) on that id is no longer switchView's early-return no-op,
 * so the existing navigation flow IS the retry — no new machinery.
 * @param {string} id @param {unknown} err */
function renderFallback(id, err) {
  const wrap = document.createElement("div");
  wrap.dataset.slot = "viewError";
  const headline = document.createElement("p");
  headline.textContent = "This view failed to load.";
  const detail = document.createElement("p");
  detail.textContent = String(/** @type {{ message?: string }} */ (err)?.message ?? err);
  const retry = document.createElement("a");
  retry.href = viewUrl(id).href;
  retry.textContent = "Retry";
  retry.dataset.slot = "retryLink";
  wrap.append(headline, detail, retry);
  stage.replaceChildren(wrap);
}

/** Resolves when the new view is in place. @param {string} id */
async function switchView(id) {
  targetId = id;
  if (currentView?.id === id) return;
  const entry = views.find((v) => v.id === id);
  if (!entry) return;
  const view = /** @type {View} */ ((await entry.load()).default);

  const swap = async () => {
    if (targetId !== id || currentView?.id === id) return; // superseded while loading
    currentController?.abort();
    currentView?.unmount();
    stage.replaceChildren();
    currentView = view;
    const controller = new AbortController();
    currentController = controller;
    try {
      await view.mount(stage, appData, {
        loadCSS,
        every,
        signal: controller.signal,
      });
    } catch (err) {
      // cancelled mount: normal shutdown (#61) — tied to THIS controller's own
      // signal, not just the error's name, so a view that throws an unrelated
      // AbortError of its own can't be mistaken for a navigation cancellation.
      if (/** @type {{ name?: string }} */ (err)?.name === "AbortError" && controller.signal.aborted) return;
      window.reportError(err); // always surfaced (console + errbar), even if superseded below
      if (controller !== currentController) return; // a newer swap already owns the stage — don't clobber it
      controller.abort(); // release whatever the partial mount opened
      try { view.unmount(); } catch { /* half-mounted teardown is best-effort */ }
      currentView = null; // nav link becomes the retry (#53)
      hasSwitchedOnce = true; // a failed switch counts too — the next success must retitle (#60)
      renderFallback(id, err);
      focusStage(); // the failure fallback also gets focus
      return;
    }
    syncNav(id);
    // Only on real switches — the boot view keeps the server-sent title (#60).
    if (hasSwitchedOnce) document.title = entry.title ? `${entry.title} · ${APP_NAME}` : APP_NAME;
    hasSwitchedOnce = true;
    focusStage(); // route-change focus move
  };
  // Animate the swap where supported (crossfade for free), else swap in place.
  // Wait for the swap and not for the animation, so that the browser restores
  // the scroll position as soon as the new view is in place.
  await new Promise((resolve) => {
    withTransition(() => swap().finally(() => resolve(undefined)));
  });
}

/** Mark the links to the active view. A link with a query or a fragment points
 * inside a view (a filter, a page number), so the view owns its state.
 * @param {string} id */
function syncNav(id) {
  for (const a of document.links) {
    const linked = a.search || a.hash ? null : viewIdFrom(a);
    // "page", not toggleAttribute's "": a screen reader reads an empty value as false.
    if (linked) a.ariaCurrent = linked === id ? "page" : null;
  }
}

/** Turn a navigation to a view into a swap. The browser keeps the rest: a file,
 * a download, a form post, a reload, a jump to a fragment.
 * @param {NavigateEventLike} event */
function onNavigate(event) {
  if (!event.canIntercept || event.hashChange || event.formData) return;
  if (event.downloadRequest !== null || event.navigationType === "reload") return;
  const id = viewIdFrom(new URL(event.destination.url));
  if (!id) return;
  event.intercept({
    focusReset: "manual", // focusStage owns focus
    // A rejection here reaches only `navigateerror`, so send it to the errbar.
    handler: () => switchView(id).catch((err) => window.reportError(err)),
  });
}

// Page chrome — theme toggle + error surfacing, shared with preview.js so the
// two pages can't drift (see lib/chrome.js).
wireTheme();
wireErrorBar();

// A bookmark from when the shell routed on the hash ("#/<id>") still opens its view.
if (location.hash.startsWith("#/")) history.replaceState(null, "", viewUrl(location.hash.slice(2)));

// Without the Navigation API every link is a normal page load, which the host
// answers with index.html, so the app still works.
/** @type {any} */ (window).navigation?.addEventListener("navigate", onNavigate);
switchView(viewIdFrom(location) ?? views[0].id);
