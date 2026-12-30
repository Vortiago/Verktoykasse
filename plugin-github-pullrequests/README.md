# pullrequests-sidecar

Follow the GitHub pull requests that your [OpenCode](https://opencode.ai) or
Claude Code session creates. The sidebar shows each as **open**, **draft**,
**merged**, or **abandoned** (closed without merging). Each entry shows its state
and number above the title. Long titles wrap.

Open pull requests and drafts come first, then the two newest finished ones. Click
**▸ older finished PRs** to show or hide the rest.

Both apps read GitHub with the `gh` CLI. Authenticate it on the machine that runs
the session, with access to the repositories you use.

## What counts

No model is involved. A pull request belongs to the session if a tool result names
it, and GitHub dates it after the start of that tool call. This includes subagents.
A result with more than ten links is a search result and does not count.

## Claude Code

```sh
claude plugin marketplace add Vortiago/Verktoykasse
claude plugin install pullrequests-sidecar@verktoykasse
```

The pull requests share one pane with the other sidecars. `/pullrequests` opens
the pane at any width.

- The title is a link, and your terminal opens it. In tmux, turn links on with
  `set -as terminal-features ",*:hyperlinks"`.
- A pull request shows as soon as the tool that created it returns.
- A pull request from before the plugin was loaded does not show.
- The list is saved with the session. It survives a resume, and `/clear` removes it.
- A run without a person, such as `claude -p`, follows nothing.

## OpenCode

Click any line of an entry to open the PR in the terminal client's default browser.

Install with OpenCode 2.6.7 or later:

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:plugin-github-pullrequests'
```

On Linux, the terminal client uses `xdg-open`.

After a reload, the plugin checks the last 15 minutes of results in recently
updated sessions, including their subagents. The session's PRs and sent notices
survive server restarts.

## Updates

The monitor checks tracked PRs about once a minute. It sends review activity
and the names of failing checks to the next model step, or resumes the main
session if it is idle. Every submitted review counts, also an approval, and so
does a comment that the session itself posts.
It also tells the session when someone merges or closes a PR.
A merged PR is final, so the monitor stops checking it.

For a failed GitHub Actions job, the notice also gives the path of a file with the
output of the steps that failed. The file is in the temporary folder of the session
in Claude Code, and in `opencode/` in the system's temporary folder in OpenCode.
