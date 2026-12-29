# ocfleet

Delegate a task from the OpenCode terminal to a full OpenCode session in rootless Podman.
Each thread starts on its own branch from committed `HEAD`. Your checkout stays on the host.

## Attach a project

Use Linux with OpenCode 2.6.7, rootless Podman, `pasta` with `--splice-only`, cgroup v2, Bash, Git, `flock`, jq, curl, tar and GNU coreutils.
Keep the full Verktoykasse checkout. Sign in to OpenCode and configure Git on the host.

Add the absolute path of `ocbox` to `plugins` in `~/.config/opencode/opencode.jsonc`.
One entry supplies the [skill](skills/ocfleet/SKILL.md), tools and sidebar.

```json
{ "plugins": ["/path/to/Verktoykasse/ocbox"] }
```

Review the project's `.opencode/Containerfile` or adapt [this example](../.opencode/Containerfile).
Save a trusted profile as `~/.config/ocbox/projects/Demo.json`:

```json
{
  "directory": "/path/to/Demo",
  "model": "openai/gpt-6.2-sol#medium",
  "repository": "owner/Demo",
  "reviewModel": "koishi/current#low"
}
```

Build the image after each recipe change:

```bash
launcher="/path/to/Verktoykasse/ocbox/ocbox.sh"
bash "$launcher" build --project Demo
```

## Delegate

> @ocfleet Start a Demo thread with GPT-6.2 Sol at medium effort. Summarise README.md and show me the reply.

The coordinator uses `spawn_thread`, `thread_result` and `send_thread`. Reuse the same request ID for a retry.
Open **Workers** or type `/workers` to see your threads. Ask the coordinator for updates. Threads cannot wake an idle coordinator.

The launcher also works directly:

```bash
worker=$(bash "$launcher" spawn --project Demo -- 'Summarise README.md.' | jq -er .worker)
bash "$launcher" result "$worker"
bash "$launcher" requests "$worker"
bash "$launcher" send "$worker" 'Which tools does it require?'
```

For `null`, check again without resending. Use `reply WORKER REQUEST_ID once|reject` for pending permissions.
**`destroy WORKER` discards the thread and its files.**

## Access

Profiled workers reach the host proxy only. The host keeps provider and GitHub credentials.
The task list and summary use extra calls to the selected model.
To allow edits and shell commands inside one worker, approve `allowWork` or add `--allow-work` before `--`.

- With `repository`, Git can fetch branches. Each commit triggers a push to the assigned `ocfleet/…` branch. Check push failures before removing the worker.
- With `draftPR: true`, host `gh` and work approval, `ocfleet-web draft TITLE < BODY_FILE` opens one draft for that branch.
- npm can download registry packages. `ocfleet-web fetch HTTPS_URL` requires a low-risk approval from `reviewModel`.
- Set `searxng` to your SearXNG base URL to enable reviewed searches with `ocfleet-web search QUERY`.

For a dedicated provider, omit `--project` and set `OCBOX_CONFIG` to a separate OpenCode JSON file with `model` and `providers`.
This mode copies the selected provider settings, including credentials. It allows direct networking and can reach your private network.
