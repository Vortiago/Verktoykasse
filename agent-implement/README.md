# Implement

Implement is an [OpenCode agent](https://opencode.ai/docs/agents)
for a prepared GitHub issue or specification. It runs as a primary agent
or a subagent.

```text
/implement #42
/implement docs/parcel-labels.md
```

The [command](commands/implement.md) selects Implement and its preferred
model in the current session. You can also select **Implement** in the
terminal's agent picker and type `Implement #42`. Build stays available.

The [agent](agents/implement.md) reads the requirements and identifies what
must stay unchanged. For substantial work, it compares three approaches and
explains its choice. It uses test-driven development and reviews the result
against both the request and the repository's standards.

[Hammond](../agent-hammond/README.md) can launch Implement for bounded
implementation assignments. Direct sessions keep Implement's own model.
Hammond can select a different worker model for each delegation.

## Install

Install [Matt Pocock's skills](https://github.com/mattpocock/skills) where
[OpenCode discovers them](https://opencode.ai/docs/skills#discovery).
Install `implement`, `codebase-design`, `tdd`, `diagnosing-bugs` and the
review skill that your copy of `implement` calls. The upstream ID is
`code-review`. Some installations use `matt-code-review`.
The `implement` skill can stay hidden from automatic discovery.
GitHub issues also require an authenticated `gh` CLI.

From the repository root, copy the two files:

```sh
config="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$config/agents" "$config/commands"
cp -i agent-implement/agents/implement.md "$config/agents/"
cp -i agent-implement/commands/implement.md "$config/commands/"
```

To choose a model for `/implement`, add a `model` line below `mode: all`
in the installed **agent** file. Use a model and variant from your catalogue:

```yaml
model: provider/model#low
```

Without a model preference, the command keeps the session model.
[OpenCode commands](https://opencode.ai/docs/commands#execution) use the
agent's model when configured. Clients that switch only the
[agent ID](https://opencode.ai/docs/agents#model) keep the session model.

## Check the installation

The model follows the workflow through instructions. Use
[permissions](https://opencode.ai/docs/permissions) to enforce read-only tests.

1. Run `opencode debug agents` in your project.
2. Check that `Implement` has mode `all` and the expected model.
3. In a test session, replace `#42` with a substantial issue in this prompt:

   ```text
   /implement #42. Stop after choosing an approach. Read only.
   ```

4. Check the selected model and the `implement` and `codebase-design` skill calls.
5. Check the issue title, three approaches and the reason for the choice.
6. Check that the working tree and issue remain unchanged.
7. Ask Hammond to delegate a read-only task.
8. Check that Implement accepts the child session and preserves the working tree.
