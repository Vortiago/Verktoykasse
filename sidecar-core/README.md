# sidecar-core

The code that the [OpenCode](https://opencode.ai) and Claude Code sidecars in this repo share.
Fix a problem here, run one command, and every plugin carries the fix.

You do not install this directory. Each plugin installs from its own Git
subdirectory, so it carries a vendored copy of the files it uses in
`<plugin>/sidecar-core/`.
[ADR 0009](../docs/adr/0009-opencode-plugins-vendor-a-sidecar-core.md) says why.

## Change the core

1. Edit the file here. Never edit a copy.
2. Run `node sidecar-core/tools/vendor.mjs`.
3. Run `node sidecar-core/tools/check-all.mjs`. It checks the core and every plugin.

`vendor.mjs` reads the imports of each plugin to find the files it needs.
There is no list to maintain. The gate of a plugin fails when a copy differs
from this directory.

## What it holds

| File | Use it for |
| --- | --- |
| `sidecar.js` | the loop: when to look at a conversation, what is new, retries, timeouts and reminders |
| `pace.js` | at most one automatic check per interval |
| `transcript.js`, `json-reply.js` | the text in a prompt, and the JSON in a reply |
| `settings.js` | the `model` and `effort` options, and how the sidebar shows them |
| `generate.ts` | one prompt to the sidecar's model |
| `request.ts` | cancellation and deadlines for a call that can outlive its caller |
| `file-store.js`, `json-files.ts` | the saved state and the log of each session |
| `ownership.ts` | one running copy per location, also after a reload without cleanup |
| `session.ts` | which sessions to follow, the pages of the session list, and the schema for a session ID |
| `reminder.ts` | a mark on a prompt that a sidecar sends, so no plugin takes it for the user's words |
| `watch.ts`, `use-watch.tsx` | terminal state that follows the server, without late or stale reads, and with a few retries |
| `older-rows.tsx` | the line that shows or hides the older entries of a list |
| `click.ts`, `dialog.ts`, `dialog-frame.tsx` | clicks, and a large dialog with a header and a scrolling body |

`claude-code/` holds the same for Claude Code:

| File | Use it for |
| --- | --- |
| `follow-session.ts` | the whole session: hooks, model calls, saved view, retries, reminders |
| `transcript.ts` | which rows are the person's words, a notice or a tool result |
| `pane.tsx` | the one pane that holds the card of every sidecar |

`sidecar.js` knows nothing about OpenCode. It takes a `Job`, which holds the
prompt and reads the reply, and a `Host`, which connects it to a tool. The
file defines both types.

## Add a sidecar

[summary-sidecar](../plugin-summary/README.md) is the smallest complete example.

1. Create `plugin-<name>/` with a `package.json` and a `tsconfig.json` like those
   of `summary-sidecar`. Each app has its own folder, `opencode/` or `claude-code/`.
   What both apps use sits beside them.
2. Add `tools/check.mjs`:

   ```js
   import { runGate } from "../../sidecar-core/tools/gate.mjs";

   runGate(import.meta.url);
   ```

3. Write the `Job` in `jobs/<name>/`.
4. Write the server half in `opencode/`. Import what you need from `sidecar-core/`
   inside the plugin, as if the files were there already:

   ```ts
   const settings = readSettings(ctx.options, DEFAULTS)
   const { signal, takeOver, release } = claimLocation("my-sidecar", ctx.location)
   const host: Host = {
     ...createFileStore(join(homedir(), ".opencode", "my-sidecar")),
     generate: textGenerator(ctx, settings),
     readMessages: async sessionID => toMessages(await ctx.session.context({ sessionID })),
   }
   const sidecar = createSidecar({ job, host, signal })
   ```

   Leave out `canRemind` and `remind` if the sidecar only shows something.
   Mark every prompt it sends with `reminderMetadata("my-sidecar")`.
5. Write the terminal half in `opencode/` with `useWatch`, `watchSession`, `click` and `openDialog`.
6. Run `node sidecar-core/tools/vendor.mjs`, then the gate. CI finds the plugin by
   its import of the core.

## Add the Claude Code half

1. Add `.claude-plugin/plugin.json` and `hooks/hooks.json` like those of
   `summary-sidecar`. Name the plugin `<command>-sidecar`.
2. Declare the saved view in `claude-code/types.d.ts`. Claude Code
   reads that file alone, so it cannot import types.
3. Write `claude-code/register.tsx`:

   ```ts
   const follower = createFollower({ self: "mylist-sidecar", job, model, effort: "low", timeout, readTool })
   followSession(on, follower)
   drawSidecarPane(on, { command: "mylist", title: "My list" })
   ```

   In `session.start`, call `attachSession` with access to the saved view, and
   register the command.
   Then answer `ui.render` for the component `card`.
4. Add the card and the command to `claude-code/pane.tsx`.
   Raise the version of every sidecar, so that an installed copy gets the new pane.
5. Run `node sidecar-core/tools/vendor.mjs`, then the gate.
6. Run `claude plugin validate <plugin>`. CI has no Claude Code, so it does not run this check.

Start Claude Code with `--plugin-dir <plugin>` to try it. Claude Code then writes
its types into the plugin, and `tsc -p <plugin>/claude-code` checks them.

## Licence

MIT
