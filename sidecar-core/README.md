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
| `model-profile.ts` | [named profiles](#model-profiles), schedules, timeouts and provider restrictions |
| `model-run.ts`, `deadline.ts` | a model request and its follow-ups, with up to two timeout backups |
| `file-store.js`, `json-files.ts` | the saved state and the log of each session |
| `ownership.ts` | one running copy per location, also after a reload without cleanup |
| `session.ts` | which sessions to follow, and the schema for a session ID |
| `reminder.ts` | a mark on a prompt that a sidecar sends, so no plugin takes it for the user's words |
| `watch.ts`, `use-watch.tsx` | terminal state that follows the server, without late or stale reads |
| `click.ts`, `dialog.ts`, `dialog-frame.tsx` | clicks, and a large dialog with a header and a scrolling body |
| `tabbed-dialog.tsx` | a [tabbed dialog](#tabbed-dialog) with a fixed title and optional pinned content |

`sidecar.js` knows nothing about OpenCode. It takes a `Job`, which holds the
prompt and reads the reply, and a `Host`, which connects it to a tool. The
file defines both types.

## Tabbed dialog

Use `TabbedDialog` when live activity competes with history or settings for space.
For a single view, keep `DialogHeader` and `fitContent`.

Each plugin supplies its own labels and views. The first tab opens by default.
Click a tab or press `Left` or `Right` to switch. The arrow keys wrap at either end.
Scroll with `Up`, `Down`, `Home`, `End` or the mouse. Press `Esc` to close.

Only the selected tab mounts its content. Switching tabs starts the new view
at the top. `pinned` keeps a short status above the scrolling body.

```tsx
import { usePlugin } from "@opencode/plugin/tui"
import { TabbedDialog } from "./sidecar-core/tabbed-dialog.tsx"

function Details(props: { status: string, history: string }) {
  const context = usePlugin()
  return (
    <TabbedDialog
      title="Example"
      text={context.theme.surface("dialog").text}
      close={() => context.ui.dialog.clear()}
      tabs={[
        { label: "Activity", pinned: () => <text>{props.status}</text>, render: () => <text>Current tasks</text> },
        { label: "History", render: () => <text>{props.history}</text> },
      ]}
    />
  )
}
```

Use `openDialog` from `dialog.ts` to open the view. Supply a fixed list of
two or more tabs. Keep long-lived state in the plugin, outside the tab.
Include both `sidecar-core/*.ts` and `sidecar-core/*.tsx` in the plugin's
`package.json` files list. Run the vendor command after adding the imports.

[Clean-code Review](../clean-code/opencode/tui.tsx) shows a pinned live result.
Its `npm run smoke` tests exercise the packaged dialog in OpenCode with `tmux`.

## Model profiles

Only plugins that use the router read profiles. [Clean-code Review](../clean-code/README.md)
is one such plugin. Other plugins keep their existing settings.

Save profiles as JSON in `~/.config/opencode/sidecar-profiles.json` on the server.
If you set `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode/sidecar-profiles.json`.
The plugin reads the file at setup only when its options name a `profile`.
Reload the location after changing this file.

```json
{
  "review": {
    "model": "local/reviewer#low",
    "timeoutMs": 3600000,
    "allowedProviders": ["local", "cloud", "other"],
    "backups": [
      {
        "model": "cloud/fast#low",
        "timeoutMs": 300000,
        "schedule": {
          "timeZone": "UTC",
          "windows": [
            {
              "days": ["Mon", "Tue", "Wed", "Thu", "Fri"],
              "start": "12:00",
              "end": "18:00",
              "model": "other/light#low"
            }
          ]
        }
      }
    ]
  }
}
```

Set `"profile": "review"` in the plugin options. This example gives the
primary 60 minutes and the backup five minutes. It uses `other/light` on
weekdays from 12:00 inclusive to 18:00 exclusive. At other times, including
weekends, it uses `cloud/fast`. The router knows no prices.

- Use `provider/model` or `provider/model#variant`. Only the primary can use
  `"session"`. The plugin supplies the default timeout for each tier.
- Each tier needs a default model. It can also have a `schedule`. Give each
  window a model, days from `Mon` through `Sun` and distinct `HH:mm` times.
  An overnight window starts on the named day. The clock follows the named
  time zone, including repeated and skipped hours. Overlapping windows fail validation.
- A plugin option overrides the corresponding profile value. A direct `model`
  also removes the inherited primary schedule unless you supply a new one.
  `backups` replaces the whole list. Use `[]` to disable backups.
- `allowedProviders` restricts the route to exact provider IDs. The profile and
  plugin lists both apply. An empty list allows none. For local-only use, list
  only providers you operate locally. The router cannot infer locality from a name.
  OpenCode still checks its own policies.

### Use a route

Load settings with `loadModelProfile(options, { timeoutMs })`. Create one
`modelRun` per independent job. Supply the parent signal, session model, model
inventory, required capability (`text` or `decision`) and optional `onAttempt`.
The [reviewer](../clean-code/opencode/reviewer.ts) shows the request loop.

`run.request` calls the provider with the selected model and a cancellation
signal. A timed-out model request retries the same input on the next tier.
The router selects that tier's model when the timeout occurs. Further requests
use the same selection and remaining time. `run.inspect` spends the same
budget on local work but cannot start a backup. The job owns its lookup limits,
evidence, reply validation and delivery. Only model calls belong in `run.request`.

Cancellation, provider errors, refusals, malformed replies and negative verdicts
never select a backup. A missing, disabled, incompatible or disallowed destination
stops dispatch. A cancelled request can still consume provider resources.
Diagnostics record model, tier, window, reason, elapsed time and outcome.
Absent token counts mean unknown, not zero. They never include the input or reply.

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
