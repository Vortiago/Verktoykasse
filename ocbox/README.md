# ocbox

Use the [ocfleet skill](skills/ocfleet/SKILL.md) to delegate tasks from OpenCode.
Each thread runs in its own rootless Podman container with a private copy of
committed `HEAD`. Local edits stay on the host. Worker changes stay in the container.

## Set up the project

Use Linux with OpenCode, local rootless Podman, `pasta`, cgroup v2, Bash, Git,
jq, curl, tar and GNU coreutils. Keep the full Verktoykasse checkout on the host.

In `~/.config/opencode/opencode.jsonc`, add the absolute path of `ocbox` to `plugins`.
If the entry is in `cli.json`, move it. Keep your other plugins.

```json
{ "plugins": ["/path/to/Verktoykasse/ocbox"] }
```

Use trusted projects. Workers have internet access and may reach your private network.
Review `.opencode/Containerfile` in the target project or adapt [this example](../.opencode/Containerfile).
Build the image from that project:

```bash
launcher="/path/to/Verktoykasse/ocbox/ocbox.sh"
bash "$launcher" build
```

## Choose a worker model

Save a dedicated OpenCode JSON file outside the project, for example
`~/.config/ocbox/worker.json`. Replace the example model and URL with ones
the container can reach.

```json
{
  "model": "local/example-model",
  "providers": {
    "local": {
      "name": "Local model",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {"baseURL": "https://models.example.org/v1"},
      "models": {"example-model": {"name": "Example model"}}
    }
  }
}
```

The launcher copies the selected provider's entire entry, including any credentials.
It does not import your OpenCode login. The task list and summary make extra model calls.

## Delegate a task

In OpenCode, open the project and ask:

> @ocfleet Use `~/.config/ocbox/worker.json` for `OCBOX_CONFIG`. Start a thread to summarise README.md and show me its reply.

Open **Workers** in the sidebar or type `/workers` to see this coordinator's
threads, tasks and summaries. Workers cannot wake an idle coordinator.
Ask `@ocfleet` to check for replies or read the conversation in Fjellheimen under **Coordinator**.

## Use the launcher directly

```bash
export OCBOX_CONFIG="$HOME/.config/ocbox/worker.json"
worker=$(bash "$launcher" spawn 'Summarise README.md.' | jq -er .worker)
bash "$launcher" result "$worker"
```

If `result` returns `null`, check again without resending the task.
Use `bash "$launcher" send "$worker" 'Which tools does it require?'` to follow up.

`send`, `result` and `destroy` select workers by name alone. Check ownership
with `bash "$launcher" list --threads`.
**`bash "$launcher" destroy "$worker"` discards the session and its files.**
