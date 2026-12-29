# sidecar-core

The code that the [OpenCode](https://opencode.ai) plugins in this repo share.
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
| `transcript.js`, `json-reply.js` | the text in a prompt, and the JSON in a reply |
| `settings.js` | the `model` and `effort` options, and how the sidebar shows them |
| `generate.ts` | one prompt to the sidecar's model |
| `file-store.js`, `json-files.ts` | the saved state and the log of each session |
| `ownership.ts` | one running copy per location, also after a reload without cleanup |
| `session.ts` | which sessions to follow, and the schema for a session ID |
| `reminder.ts` | a mark on a prompt that a sidecar sends, so no plugin takes it for the user's words |
| `watch.ts`, `use-watch.tsx` | terminal state that follows the server, without late or stale reads |
| `click.ts`, `dialog.ts`, `dialog-frame.tsx` | clicks, and a large dialog with a header and a scrolling body |

`sidecar.js` knows nothing about OpenCode. It takes a `Job`, which holds the
prompt and reads the reply, and a `Host`, which connects it to a tool. The
file defines both types.

## Add a sidecar

[summary-sidecar](../summary-sidecar/README.md) is the smallest complete example.

1. Create the directory with a `package.json` and a `tsconfig.json` like those
   of `summary-sidecar`.
2. Add `tools/check.mjs`:

   ```js
   import { runGate } from "../../sidecar-core/tools/gate.mjs";

   runGate(import.meta.url);
   ```

3. Write the `Job` in `jobs/<name>/`.
4. Write the server half. Import what you need from `sidecar-core/` inside the
   plugin, as if the files were there already:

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
5. Write the terminal half with `useWatch`, `watchSession`, `click` and `openDialog`.
6. Run `node sidecar-core/tools/vendor.mjs`, then the gate. CI finds the plugin by
   its import of the core.

## Licence

MIT
