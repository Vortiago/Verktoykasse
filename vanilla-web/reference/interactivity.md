# Interactivity — re-renders, overlays, forms

Read this when a view shows live (SSE-driven or polled) data, has menus/modals,
or has forms.

## Declarative over imperative

Prefer a platform attribute to a JS listener — behaviour then reads off the
element. The Overlays, Actions, and Forms rules below are this applied; drop to
`addEventListener` (always `{ signal }`-scoped, so teardown is structural) only
for what no attribute covers.

## Re-renders — guarded by default (the no-flicker rule)

Live-updating UIs (SSE-driven or polled) clobber open dropdowns, focused inputs,
and text selections when they swap DOM. The rule set, in order of preference:

1. **Mutate in place** for values that change every tick (counters, clocks,
   progress, appended feed lines): update `textContent` / toggle `hidden` on
   existing nodes. No swap → nothing to clobber.
2. **Every region swap goes through `renderRegion(host, build, {sig})`** — never
   raw `replaceChildren`/`innerHTML` on polled data. It skips the swap when `sig`
   is unchanged, and — if it isn't — while a control inside `host` is focused,
   while a popover or `<dialog>` inside `host` is open, or while a text selection
   touches `host`; a deferred swap flushes the instant the interaction clears — no
   next tick required. The sig is checked *first*, because it's a no-op rather
   than a deferral: the sig is recorded only on a swap, so an unchanged one proves
   the DOM already matches and nothing is owed even if the host is held. It
   **returns whether the region was held**: `false` means it swapped *or* the sig
   was unchanged (nothing to retry), so a `while (held) retry` loop terminates.
3. **Signature hygiene:** `sig` is a cheap string of exactly what the region
   renders. A fast-ticking value must never share a sig with an O(content) region
   — one progress tick must not force a 3000-row table rebuild. Separate regions,
   separate sigs. For an out-of-band change the sig can't see (a lazy body
   landed, a mutation just changed what `build()` returns), `markRegionStale(host)`
   forgets the recorded sig so the next call rebuilds — never `force:true`,
   which would clobber a held interaction.
4. **Gate at the data layer too:** skip the whole render pass when the payload is
   unchanged (compare a JSON string or ETag). With SSE (see `reference/server.md`)
   this gate moves to the server: no change → no event → no render pass at all —
   the strongest anti-flicker move is the render that never fires.
5. **The hold is a predicate — `heldInside(host)`.** It's the same
   focus/overlay/selection decision `renderRegion` makes internally, exported for
   the render shapes `renderRegion` can't serve: an in-place updater that rewrites
   text every tick (no build closure exists to replay), or a `reconcileList` driven
   by materialized items (a held render must re-derive from live state, not replay a
   captured build). Use it instead of hand-rolling the guards — a re-derived
   predicate drifts from canon, and it would miss things the real one covers, like
   the overlay branch's MutationObserver fallback for an overlay removed without
   `close`/`toggle`.

   `selectionInside(host)` remains exported as its narrower selection-only face.
   It is the narrower question, not the cheaper one. Reading `Selection` state
   forces a synchronous style and layout update in Blink, so a collapsed
   short-circuit still costs a layout, while `heldInside`'s focus and overlay
   guards force none. Canon takes that read once per synchronous pass and shares
   it with every host asked in that pass, so ask many hosts in one pass: an
   `await` between them starts a new pass and a new read. Pick `selectionInside`
   only where it is the only question that applies, such as a text-only in-place
   updater with no focusable control and no popover/`<dialog>` inside it. Reach
   for `heldInside` wherever the host can hold focus or an overlay, which is most
   hosts.

   Which shape you use depends on whether `renderRegion` renders that host at all:

   ```js
   // A host renderRegion never touches (a reconcileList target, an in-place
   // updater): ask the predicate and skip. There's no canon registry to collide with.
   if (heldInside(listHost)) { retryNextTick = true; return; }
   reconcileList(listHost, items, keyOf, create, update);

   // A host renderRegion DOES render: keep routing it through renderRegion with
   // defer:false, which reports the hold and arms nothing.
   if (renderRegion(panel, build, { sig, defer: false })) retryNextTick = true;
   ```

   Pick one strategy per host: two hold registries on the same host drift apart —
   canon's pending entry freezes at its tick's build while the app's absorbs newer
   ones, then canon flushes the stale one in behind it. A `defer:false` call drops
   any self-flush canon left armed, which is what keeps the two from coexisting —
   so for a `renderRegion` host use that call, **not** a bare `heldInside` early
   return, which never reaches the pending entry.
6. **Long, keyed lists use `reconcileList`, not `renderRegion`.** Where
   `renderRegion` DEFERS a swap of a whole region while a control inside is
   focused, `reconcileList(host, items, keyOf, create, update)` updates a list
   in place around the interaction: it matches rows by key and moves survivors
   with `moveBefore()` (preserving focus, selection, scroll, animations, and an
   open `<details>`), creating only new keys and dropping gone ones. Fold a
   row's content into its key + omit `update` to recreate changed rows while
   unchanged ones keep their state. Gate the call on a cheap list-signature so
   it runs only when the row set changes, and pair it with
   `content-visibility: auto` on the rows for off-screen skipping — the native
   virtual-list recipe (see `reference/css.md`).

Two things the selection guard gets asked about. It uses `Range.intersectsNode`,
which is a strict **superset** of testing the selection's endpoints, not a
different case: a boundary point inside the host implies the range intersects it,
so everything an endpoint test caught still holds — plus the range that starts
*before* the host and ends *after* it (⌘A over a panel), where neither endpoint is
inside. And every range is asked, since a multi-range selection can cross the host
with any of them.

Apps with live updates (SSE or polling) + interactive controls should carry an
e2e clobber guard: a test that focuses every control, crosses an update (a poll
tick or a pushed event), and fails if a node was rebuilt under the focus. The
toolkit's own is `testing/tests/e2e/render-hold.spec.js` — copy its shape. Note
what it pins beyond the obvious: a swap deferred by focus must not land when focus
moves to *another element inside the same host*, because `focusout` fires before
the incoming element is focused (and parks `document.activeElement` on `<body>`
for its duration), so a flush that re-read the guards would rebuild the host out
from under whatever was about to receive focus — including a button mid-mousedown,
which silently swallows its `click`.

## Animating a user-initiated change — `withTransition`

The rules above keep *polled* swaps invisible. The opposite case — a change a
person just triggered (switching a tab, opening a detail, expanding a panel,
sorting a column, a user-clicked add/remove) — should be *visible*: wrap the DOM
mutation in `withTransition(update)` (render.js) and the browser crossfades between the
before and after states via the View Transition API. Style it entirely in CSS
with the `::view-transition-*` pseudo-elements; give elements that should morph
across the change a shared `view-transition-name` (e.g. a `reconcileList` row
that reorders). Chrome/Edge ≥111; where unsupported the swap just happens
instantly.

```js
tab.addEventListener("click", () => withTransition(() =>
  renderRegion(panel, () => viewFor(tab.dataset.id), { force: true })), { signal });
```

Do **not** wrap polled/SSE re-renders in it. A view transition is single-flight
per document (a new one skips the one in flight) and animates on every call, so
on a fast re-render path it produces shimmer and self-cancelling transitions —
the *trigger* decides, not the helper: a human action animates, a timer swaps
instantly through `renderRegion`/`reconcileList`. Two more notes: motion is
opt-out globally via the shell's `prefers-reduced-motion` block (see
`reference/css.md`), so `withTransition` never checks it; and `update` runs
asynchronously under a real transition, so don't read the new DOM right after
the call — `withTransition` returns the transition (a resolved-`finished` shim
where unsupported), so `withTransition(update).finished.then(() => …)` acts once
it settles (e.g. to move focus) without dropping back to the raw API.

## Pending state — attribute-driven, styled in CSS

For an *initial* or *user-triggered* load — opening a view, a submit, a
load-more — mark the target region busy and let CSS, not JS, render the busy
look. `withPending(host, work)` (templates.js) sets `aria-busy="true"` for the
life of the promise (ref-counted across overlapping calls) and clears it in a
`finally`, so a rejection can't strand the spinner; `aria-busy` also tells
assistive tech to hold partial-update announcements until the region settles. No
per-app loading-flag bookkeeping, and it composes with `renderRegion` (the
deferred swap lands when the data arrives). Background SSE/poll updates don't use
this — a busy flash every tick is exactly the flicker the no-flicker rule
prevents; they re-render silently instead.

```js
await withPending(listHost, get("/rows", { signal }));
```

```css
@scope (.list) {
  :scope[aria-busy="true"] { opacity: 0.6; cursor: progress; }
}
```

## Overlays — native dialog and popover, never hand-rolled

No DIY absolutely-positioned overlay divs with open/close state in JS:

- **Modals**: `<dialog>` + `dialog.showModal()` — focus trap, ESC-to-close,
  `::backdrop`, top layer, all free. Light-dismiss (backdrop click) is the
  `closedby="any"` attribute, not a JS backdrop-click listener.
- **Dropdowns / menus / tooltips**: the `popover` attribute + `popovertarget` on
  the trigger button — zero JS for open/close, light-dismiss (click-outside, ESC)
  built in.

  ```html
  <button popovertarget="run-menu">⋯</button>
  <div id="run-menu" popover class="menu">…</div>
  ```

- **Select-shaped dropdowns**: don't rebuild `<select>` as a div listbox just to
  style it — opt the native control into full styling with `appearance:
  base-select` (on both the `<select>` and its `::picker(select)`), put rich
  markup (icons, two-line options) straight in the `<option>`s, and mirror the
  chosen one with `<selectedcontent>`. Keyboard nav, type-ahead, ARIA, top-layer
  positioning and light-dismiss stay native — the whole custom-combobox JS
  disappears. Chrome/Edge ≥135 and Safari ≥27. Firefox shows a plain native
  select.

- **Buttons that open/close an overlay**: the Invoker Commands API — `command` +
  `commandfor` on a `<button>` — drives an overlay declaratively with zero JS,
  and unlike `popovertarget` it also covers `<dialog>` (open *and* close). Reach
  for it for close/confirm buttons and any trigger that isn't already a popover
  invoker, instead of an `onclick` that calls `.showModal()` / `.close()`:

  ```html
  <button command="show-modal" commandfor="confirm">Delete…</button>
  <dialog id="confirm">
    …
    <button command="request-close" commandfor="confirm">Cancel</button>
  </dialog>
  ```

  Values: `show-modal` / `close` / `request-close` for dialogs (`request-close`
  fires a cancelable `cancel`, mirroring ESC); `toggle-popover` / `show-popover` /
  `hide-popover` for popovers. The invoker must be a real `<button>`. All
  three engines ship these, see `reference/compat.md`. The same `command`/`commandfor` mechanism
  also drives non-overlay app actions → see **Actions** below.

- **Accordions / disclosure**: `<details>`; a shared `name` attribute makes a
  group exclusive-open. No accordion JS.
- Anchor a dropdown to its trigger with CSS anchor positioning: `position-anchor:
  auto` and `position-area` on the popover. `popovertarget`, `commandfor` and
  `showPopover({ source: trigger })` each make the trigger the implicit anchor, so
  no `anchor-name` is needed. A named anchor lives on the trigger's style, and a
  second overlay on the same trigger overwrites it.
- Give a composite widget its arrow keys with `focusgroup` beside its role, such as
  `<div role="menu" focusgroup="menu">`, not with a keydown handler. The group is
  then one tab stop. Chrome/Edge ≥150, and elsewhere each item stays a tab stop.
- Open/close animation is pure CSS: `@starting-style` for the entry state,
  `transition-behavior: allow-discrete` so `display` can transition — no JS
  animation hooks.
- `renderRegion` defers swaps while a popover or `<dialog>` inside the host is
  open (same guard as focus/selection), so live re-renders can't snap an open
  menu shut. It flushes on `toggle`/`close` *and* on the overlay leaving the DOM
  without either event (`overlay.remove()`, a parent re-render) — a
  MutationObserver covers that, so a pending swap can't strand on a quiet stream.
  That fallback is one more reason to ask `heldInside(host)` rather than
  re-deriving the guard in an app: a hand-rolled one wouldn't have it.

## Actions — delegated commands, not a fan of `onclick`s

A `command` whose value starts with `--` (`command="--archive"`) is a *custom*
command: clicking the button fires a `CommandEvent` on the `commandfor` target
with `e.command === "--archive"` and `e.source` the button. One delegated
listener on the target replaces a fan of per-button `onclick`s, and the action
still reads off the markup (the declarative-over-imperative rule). Chrome/Edge
≥135; where unsupported the button fires no `CommandEvent` (no fallback) — wire a
plain `onclick` if the action must work off-target.

```html
<button command="--archive" commandfor="inbox">Archive</button>
<ul id="inbox">…</ul>
```
```js
inbox.addEventListener("command", (e) => {
  if (e.command === "--archive") archive(e.source);
}, { signal });
```

**The pattern, precisely** (this is what `vanilla-components`' alert/checklist-row/
panel wire): ONE `command` listener on the component's root, not one per button —
`e.command` is the invoked value, `e.source` is the invoking button (works
whether that button lives inside the component's own template or was authored
by the caller). Targeting doesn't need an id both ways:

- **A component's OWN internal button** (e.g. alert's ✕) wires itself to the
  root via the `commandForElement` IDL property — `closeBtn.commandForElement =
  el` — no id needed, since the component controls both ends and the root may
  not have one.
- **A caller-authored EXTERNAL button** targets the component the normal HTML
  way: `commandfor="<id>"`, where the caller has put that id on the
  component's root itself (`panelHandle.el.id = "notes"`).

Callback props (`onDismiss`, `onToggle`, …) and custom commands are not
competing mechanisms — they're the two ends of the SAME contract, for two
different callers: a callback prop is how the component talks back to the JS
that BUILT it (component-internal wiring — unaffected by any of this); a custom
command is how markup ANYWHERE else on the page reaches in, declaratively, with
no reference to the built handle at all. A component that grows a custom
command keeps its callback prop too — the command handler in the factory calls
it (`onDismiss?.()`, `onToggle?.(next)`) so both callers see the same event.

**Recipe — `table-shell` row actions.** `table-shell` ships no command code of
its own (rows are caller-filled, so there's no single root the shell could
listen on for a caller's own row buttons) — but the pattern still applies, one
level up, in the CALLER's own row-building code:

```html
<table id="run-table">…</table>
<!-- caller fills tbody with rows like: -->
<tr data-id="42">
  <td>…</td>
  <td><button command="--retry" commandfor="run-table">Retry</button></td>
</tr>
```
```js
runTable.addEventListener("command", (e) => {
  if (e.command !== "--retry") return;
  const row = /** @type {HTMLElement} */ (e.source).closest("tr");
  retry(row?.dataset.id);
}, { signal });
```

One listener on the table root — not one per row-button — regardless of how
many rows `reconcileList` cycles through; `e.source.closest("tr")` recovers
which row fired it. Chrome/Edge only for all of the above: `command`/`commandfor`
≥135, `commandForElement` ≥135 (see `reference/compat.md`).

## Forms — native validation, no form layer

- Constraints live in markup: `required`, `pattern`, `min`/`max`, `maxlength`,
  the right `type=`. Submit handlers call `form.reportValidity()` and read
  `new FormData(form)` — always a real `<form>`, so Enter-to-submit and validation
  come free.
- Invalid styling uses `:user-invalid` / `:user-valid` — they fire only after the
  user touches a field, so nothing is red on first paint.
- Input UX is markup too: `inputmode`, `enterkeyhint`, and `autocomplete` with
  real tokens (`email`, `one-time-code`, `current-password`).
- A `<textarea>` that grows with its content is `field-sizing: content` in CSS,
  not an `input` listener writing `scrollHeight` back to the height; cap it with
  `max-block-size`. Chrome/Edge ≥123.
