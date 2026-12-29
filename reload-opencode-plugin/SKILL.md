---
name: reload-opencode-plugin
description: Reload an installed OpenCode terminal plugin when a sidebar or dialog still shows old code after an update, or terminals disagree. Use for package reloads, including when /reload fails. Preview first and require approval before changing shared settings.
compatibility: Tested with OpenCode 2.6.7 on Linux. Requires Python 3.11 or later and a filesystem that supports renameat2 exchange.
---

# Reload an OpenCode terminal plugin

OpenCode can report a current package while a terminal still runs an older version.
The [2.6.7 loader](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/plugin/context.tsx#L681-L687)
reuses the imported code when the package target and options match.
Switching a plugin off and on can reuse that code too.

## Preview

Reloading leaves saved content unchanged. If only the text of a pitch looks
old, check its time row first.

1. Identify the affected plugin and the expected change in its interface.
2. From this skill's directory, run the script with the exact server plugin ID or package target.

   ```sh
   python3 scripts/reload.py summary-sidecar
   ```

   For a terminal-only package, use its exact target from `opencode plugin list`.
   Quote targets that contain shell characters.

3. Compare the installed version with the expected release.
4. If an update is needed or the script refuses the reload, stop.

The preview checks the home directory's plugin inventory and the local package cache.
It leaves `cli.json` unchanged. The script skips local directories and
server-only plugins. It stops at any disable directive because a terminal
plugin can have a different ID from its server component.
Keep disable directives and explicit options in place.

## Request one reload

1. Get explicit approval for this plugin and version across **all terminals sharing `cli.json`**.
   Explain that the script sets empty options for six seconds and restores the settings.
   Approval applies to one reload.
2. After approval, repeat the command with the exact `--apply` argument printed by the preview.

   ```sh
   python3 scripts/reload.py summary-sidecar --apply VERSION:TARGET_KEY
   ```

   The script checks both the version and the package target. If either changes, start with a new preview.

3. Check the exit status and restoration message.
4. If restoration fails, report the paths of both files and stop. Keep both copies for comparison.

The [CLI settings](https://opencode.ai/docs/cli/config#plugins) temporarily supply `options: {}` for the same package.
OpenCode [distinguishes empty options from absent options](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/tui/src/plugin/context.tsx#L745-L747).
One request covers the shared file. The script preserves unrelated edits made during the wait.
It issues no update, server restart or model request.

## Verify

Check the expected change in each affected terminal. For example, reopen **Elevator pitch** and check the time row.
**Update time unknown** confirms the new renderer for a pitch without a recorded date.
Use the existing pitch for this check. **Refresh** requests a new summary.

If you cannot see a terminal, report the reload request and restoration separately from visual confirmation.
The installed version alone cannot establish what a terminal displays.
