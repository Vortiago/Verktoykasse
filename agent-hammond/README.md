# Hammond

Hammond is an OpenCode primary agent. It routes exploration and implementation
to different subagents.

- Exploration goes to `general` with a read-only assignment.
- Implementation goes to [Implement](../agent-implement/README.md) with a
  bounded assignment.
- Hammond reviews the report, diff, and test evidence. It does not edit files
  itself.

Select `hammond` in the agent picker. Build remains the default.

## Install

Install [Implement](../agent-implement/README.md) first. Then copy Hammond
from the repository root:

```sh
config="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$config/agents"
cp -i agent-hammond/agents/hammond.md "$config/agents/"
```

Replace `provider/coordinator-model#low` and `provider/worker-model#high` in
the installed file. Use models and variants from your catalogue.

Implement must use `mode: all`. The supplied Implement file already has this
mode. Hammond selects the worker model for each delegation.

## Check the installation

1. Run `opencode debug agents`.
2. Check that `hammond` has mode `primary`.
3. Check that `Implement` has mode `all`.
4. Select `hammond` in a new session.
5. Confirm the coordinator model in the session.
6. Request read-only exploration.
7. Check that no files change.
8. Request a bounded implementation in a disposable repository.
9. Check the worker model, diff, and test evidence.
