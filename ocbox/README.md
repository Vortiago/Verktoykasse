# ocbox

`ocbox` lets an OpenCode session on your host coordinate several workers.
Each worker has its own Git checkout, home directory and rootless Podman container. See the [architecture diagram](#architecture).

## Start a session

Use Linux with local rootless Podman, `pasta`, cgroup v2, Bash, Git, jq, curl, tar and GNU coreutils. The project image supplies the development tools.

From the Verktoykasse root, ask your coordinator:

> Run `bash ocbox/ocbox.sh spawn` twice. Show me the two sessions with `bash ocbox/ocbox.sh list`.

For the first build, or to run the commands yourself:

```bash
launcher="$PWD/ocbox/ocbox.sh"
ocbox() { bash "$launcher" "$@"; }
ocbox build
worker=$(ocbox spawn | jq -er .worker)
ocbox list
ocbox destroy "$worker"
```

`build` uses the [project Containerfile](../.opencode/Containerfile). Review it before building. The build has an empty project context, so `COPY` cannot collect files from your checkout.
Keep the launcher in a Verktoykasse checkout. The base image includes the committed [task list](../tasklist-sidecar/) and [summary](../summary-sidecar/) sidecars from that checkout.
Repeat `build` when either sidecar changes in `HEAD`, or after editing either Containerfile or the worker startup script.
`spawn` only runs a previously built image.

`spawn` prints a JSON record with the worker name, session ID, loopback endpoint, project, revision and selected model.
Running it twice creates two independent sessions. Each starts at committed `HEAD` in `/workspace`. Local edits, history, remotes and submodule contents stay out of the copy.

Without a model, `spawn` creates an idle session for checking the environment. It never imports your host OpenCode login.

## Architecture

The coordinator sends tasks through `ocbox.sh`. The optional sidebar and Fjellheimen dashboard use the same launcher to read progress.

```mermaid
flowchart TB
    subgraph host["Host"]
        Coordinator["OpenCode coordinator"] <-->|tasks and replies| Launcher["ocbox.sh"]
        Sidebar["Workers sidebar"] -->|monitor| Launcher
        Dashboard["Fjellheimen"] -->|threads and messages| Launcher
        Launcher -->|committed HEAD| Podman["Rootless Podman"]
        Project["Project image<br/>with tools and sidecars"] --> Podman
    end
    subgraph workers["Separate containers"]
        A["Worker A<br/>OpenCode session<br/>Private Git checkout"]
        B["Worker B<br/>OpenCode session<br/>Private Git checkout"]
    end
    Podman -->|spawn| workers
    Launcher <-->|authenticated API| workers
    A --> Network["Internet and model API"]
    B --> Network
```

Workers share the project image. Each runs its own OpenCode server and keeps its changes inside the container.
When a coordinator starts a worker, the launcher records the coordinator, container and session IDs on the host.
The launcher reads tasks and summaries through Podman and uses the worker's loopback API for conversations.

### Coordinator ownership

The diagram shows one coordinator. Two coordinators can start workers from the same checkout at the same revision.
Each sidebar [shows its own threads](test/test-monitor.sh) using the session ID of the coordinator.

An [area](../CONTEXT.md#opencode-coordination) describes the work a coordinator looks after.
For example, one coordinator could cover the Fjellheimen dashboard and another its host agent.
Naming areas is a future feature. Renaming an area must preserve thread ownership and permissions.

`monitor` filters by coordinator and `messages` checks the coordinator, worker and session together.
`send`, `result` and `destroy` select a worker by name without checking which session called them.
Check the owner with `list --threads` before using those commands.

### Planned: tools and two-way messages

The coordinator should have the same tools on the host and in a container.
Start with [native OpenCode tools](https://opencode.ai/docs/build/plugins/server#tools).
The CLI can remain a client. A [Model Context Protocol (MCP) server](https://opencode.ai/docs/mcp-servers) could expose the same operations to containers.

```mermaid
flowchart TB
    A["Coordinator A<br/>Dashboard"] <-->|messages| B["Coordinator B<br/>Host agent"]
    A <--> View["Thread: conversation view"]
    A <--> Search["Thread: search"]
    B <--> Health["Thread: health checks"]
```

- `spawn_thread` requests a worker for an approved project. The host chooses the image, starts Podman and records the caller as owner.
- `send_message` lets either side start a conversation. Replies identify the original message. The recipient can receive a question while idle.
- Sibling threads exchange messages through their shared coordinator. For example, **Search** can ask **Conversation view** which fields it needs.
- Coordinators can exchange messages without gaining control of each other's threads. A container receives no Podman socket or credentials for other sessions.

## Install the coordinator skill and sidebar

Use the local Verktoykasse checkout on the machine running OpenCode and Podman.
Add this directory's absolute path to `plugins` in `~/.config/opencode/opencode.jsonc`. Keep the other entries.
If you already enabled the sidebar in `cli.json`, move its entry here.

```json
{
  "plugins": ["/path/to/Verktoykasse/ocbox"]
}
```

One [OpenCode plugin](https://opencode.ai/docs/build/plugins) provides both parts.
The server registers the [ocfleet skill](skills/ocfleet/SKILL.md) with the local launcher path. The terminal shows the sidebar.
Removing the plugin removes its skill. An existing skill named `ocfleet` takes precedence.

Try **`@ocfleet Show my threads and read the latest reply.`** For new tasks, [configure a worker model](#send-a-task).

The skill teaches the coordinator which commands to run. The launcher talks directly to each worker's OpenCode server.
Workers can ask questions in plain text. The coordinator reads the reply with `result` and answers with `send` in the same thread.
The coordinator must check for replies. Workers cannot wake an idle coordinator.

## Watch workers in the coordinator

The launcher records the calling session's `OPENCODE_SESSION_ID` on the host.
The sidebar lists only workers that this session started. It shows **Workers · 0** when the list is empty.
It checks again five seconds after each read.
Click the heading to see all workers for this session. Click a worker to see its details first.
If the sidebar is hidden, press **Ctrl+X** followed by **B** to show it.
Type **`/workers`** to open the panel directly. The panel fills a narrow terminal. Press **Esc** to return.

`ocbox monitor "$OPENCODE_SESSION_ID"` reads container status and saved sidecar files through local Podman.
The monitor uses no worker passwords, worker API requests or model calls. It shows no transcript or sidecar logs.
**Container unavailable** means the status check failed. **Container missing** means Podman confirmed that the container is gone.
`ocbox list` shows every worker and its endpoint. It omits coordinator IDs and sidecar data.

### Show worker conversations in a dashboard

In Fjellheimen, open **Coordinator** and search for the worker name or project.
Select the worker under its coordinator to see its conversation, tasks and saved summary. Expand a tool call to see its input and result.
Choose **← Coordinator** to return. You can also select a worker under **Summary & tasks → ocbox threads**.

`ocbox list --threads` prints one JSON line per worker. Match `coordinator` to the host session ID.
`session` identifies the worker inside its container. If the worker has no valid coordinator ID, `coordinator` is `null`.

The listing includes `worker`, `project`, `revision`, `model` and the container `status`.
`activity` describes the worker session: `busy`, `idle`, `succeeded`, `failed`, `interrupted` or `unknown`.
`completed` and `total` count tasks in the saved task list. Without a saved list, both counts are zero.
The listing omits endpoints, passwords, task text, summaries and messages.

`ocbox monitor "$coordinator"` returns the saved tasks and summary for each worker of that coordinator.
Match both `worker` and `session` to the listing. `hasTaskList` distinguishes an empty list from a missing list.
`markdown` tells the reader how to display `pitch`. The headline and measurements use plain text.

When you select a worker, the dashboard can read its conversation with the three IDs from the same row:

```bash
ocbox messages "$worker" "$coordinator" "$session"
ocbox messages "$worker" "$coordinator" "$session" "$cursor"
```

`messages` checks that the worker belongs to that coordinator and session.
The launcher authenticates with the worker without sending its password to the dashboard.
The worker must still be running. Reading its messages makes no model calls.

Each page contains up to 24 OpenCode records, newest first. `data` includes prompts, replies, tool calls and results, shell commands and notes.
Use `cursor.next` for the previous page until it is `null`. Read the first page again to see new messages.
The launcher excludes provider records, private reasoning and file attachments. It keeps attachment names and media types.

Restrict dashboard access to people you trust. Messages and tool results can contain project files or sensitive text.

## Send a task

Choose an approved model endpoint reachable from the container. Its `localhost` refers to the worker itself.
Use a dedicated OpenCode V2 JSON file outside the repository, for example `~/.config/ocbox/worker.json`.
Replace the example address and model ID with your own:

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

The worker can read the selected provider's entire entry. Use only credentials you intend to give it.
The launcher copies the `model` and its matching provider entry. Project OpenCode settings still apply inside the container.
Check those settings before giving the worker a credential. The worker has its own environment, so host environment variables cannot supply its credentials.

```bash
export OCBOX_CONFIG="$HOME/.config/ocbox/worker.json"
worker=$(ocbox spawn 'Read README.md and summarise the project.' | jq -er .worker)
ocbox result "$worker"
ocbox send "$worker" 'Which tools does it require?'
ocbox result "$worker"
```

`send` returns when OpenCode accepts the task. `result` shows the latest completed reply and any error.
It returns `null` before the first reply and while a task is queued or running. `list` reports container status, independent of task completion.

### Tasks and summaries

Every new worker loads both sidecars. An idle worker needs a model before it can process a task.
The sidecars make additional calls to the worker's configured model. They can send conversation excerpts and tool output to that model.
The task list can also remind the worker about unfinished tasks.

The sidebar shows the saved headline, session activity and completed task count. The panel adds the summary, measurements, task names and their status.
The sidecars update after session events, so the text can lag behind the work. **Replied** means the turn succeeded. Open tasks can remain.
Without a session update, **Container running** describes the container only.

## Remove a worker

**Destroying a worker discards its files and session.** Use the exact name from `list`:

```bash
ocbox destroy "$worker"
```

## Boundaries

- Use trusted projects. The worker can reach the internet and may reach services on your private network. Containers share the host kernel.
- Each worker has two CPUs, 4 GiB of memory and a limit of 512 processes. The launcher mounts no host checkout, home or container socket.
- The server requires a unique password on a dynamic host loopback port. Private records live in `${XDG_STATE_HOME:-$HOME/.local/state}/ocbox/`.
- The session allows ordinary reads, globs and searches. Other actions can wait for approval. The launcher does not yet answer requests or export patches.

## Use another project

1. Add `.opencode/Containerfile` based on `localhost/ocbox-base:1`.
2. Install project tools as `USER root` during the build.
3. Finish the image as `USER worker`.
4. From that project, run `bash /path/to/Verktoykasse/ocbox/ocbox.sh build`.
5. Run `bash /path/to/Verktoykasse/ocbox/ocbox.sh spawn`.

## Verify

From this directory, run `bash test/run.sh`. The tests build the image and run ShellCheck and the sidebar tests inside it.
They start real OpenCode servers and both sidecars with a loopback test provider. No model account is required.
They check coordinator links, live messages, earlier pages and isolation between workers.
With OpenCode and tmux on the host, the suite loads `@ocfleet` and checks the sidebar and `/workers` from one plugin entry.
For the TUI type check, run `npm install --ignore-scripts --no-package-lock` and `npm run check` in this directory.
