# 0008: The shell routes on real URLs

- Status: Accepted
- Date: 2026-12-22
- Deciders: Atle

## Context

`shell.js` routed on `location.hash` (`#/runs`). Issue #51 asked if the Navigation API and
real URLs (`/runs`) are worth their cost. Two things held it back:

1. **Browser support.** This is now closed: Chrome/Edge 102, Firefox 147, Safari 26.2.
2. **The host.** A deep link asks the server for `/runs`, which is not a file. With a hash,
   the server only ever saw `/`, and any static host worked with no configuration.

## Decision

- **The URL path is the source of truth.** One `navigate` listener covers link clicks, back,
  forward and calls from code. The view contract and the registry do not change.
- **`serve.mjs` answers a path with no file and no extension with `index.html`.**
  `reference/deploy.md` §4 gives the rule for other hosts.
- **`<base href>` in `index.html` is the one place that names the mount point.** Assets and
  view links are relative to it, so an app under a sub-path changes one line.
- **No second router for older browsers.** Without the API, a view link is a page load, and
  the host's rule answers it.
- **`preview.html` keeps its hash.** It is a file, not an app with views, and the hash works
  there with no rule on the host.

## Consequences

- The host rule is now a requirement. A host with no rewrite and no custom 404 page can
  serve only `/` as an entry point.
- The browser now restores the scroll position on back and shows its loading state during a
  slow mount. The hash router had neither.
- A link that is only a fragment (`href="#log"`) resolves against `<base>` and leaves the
  view. Write `./runs#log`.
- An app that copies the new `shell.js` must also copy `serve.mjs`, add `<base href="/">`
  and change its nav links to `./<id>`. An old `/#/<id>` bookmark still opens its view.

## Alternatives considered

- **Keep the hash.** It works on every host. Rejected because the apps run on `serve.mjs`,
  where the rule costs nothing to the app.
- **Root-absolute links (`/runs`) and no `<base>`.** Fragment-only links would keep working.
  Rejected because an app under a sub-path would then change every link and asset URL, and
  the components that render nav links would need to know the mount point.
- **Parameters in the path (`/runs/42`).** Not part of this change, because no view needs
  one yet. `URLPattern` is the matcher to use when one does.
