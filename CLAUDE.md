# Verktøykasse

A toolbox of skills Claude reads and tools I run myself. See `CONTEXT.md` for
the domain language.

## Agent skills

### Issue tracker

Issues live as GitHub issues in `Vortiago/Verktoykasse`. Use the `gh` CLI.
See `docs/agents/issue-tracker.md`.

### Triage labels

Each of the five canonical triage roles uses its own name as the label string,
so no mapping is needed. All five labels already exist on the GitHub repo.
See `docs/agents/triage-labels.md`.

### Domain docs

This repo is single-context. Read `CONTEXT.md` and `docs/adr/` at the repo
root. See `docs/agents/domain.md`.

## Writing rules

Every session here follows both files, on a machine without the install too.

@clean-code/clean-code-rules.md
@simplified-technical-english/ste-rules.md
