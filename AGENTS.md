# Verktøykasse

This repository contains agent skills and developer tools. See `CONTEXT.md`
for the domain language.

## Public examples

Use generic names in READMEs, examples, code comments, tests and pull requests.
Keep private hostnames, model aliases, URLs and paths in local settings.
Use placeholders such as `provider/model`, `https://example.com` and
`/path/to/project`. Name public products and APIs when readers need them.
Check the diff and the pull request description for private names before publishing.

## Agent skills

### Issue tracker

Issues live as GitHub issues in `Vortiago/Verktoykasse`. Use the `gh` CLI.
See `docs/agents/issue-tracker.md`.

### Triage labels

Each of the five canonical triage roles uses its own name as the label string.
All five labels already exist in the GitHub repository.
See `docs/agents/triage-labels.md`.

### Domain docs

This repository has one domain. Read `CONTEXT.md` and the relevant decisions
in `docs/adr/` at the repository root. See `docs/agents/domain.md`.
