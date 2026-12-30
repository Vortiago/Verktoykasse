# opencode-github-pullrequests

Follow the GitHub pull requests that your [OpenCode](https://opencode.ai) or
Claude Code session creates. The sidebar shows each as **open**, **draft**,
**merged**, or **abandoned** (closed without merging). Each entry shows its state and number above the title. Long titles wrap.

Both apps read GitHub with the `gh` CLI. Authenticate it on the machine that runs
the session, with access to the repositories you use.

## Claude Code

```sh
claude plugin marketplace add Vortiago/Verktoykasse
claude plugin install pullrequests-sidecar@verktoykasse
```

The pull requests share one pane with the other sidecars. `/pullrequests` opens
the pane at any width.

- The title is a link, and your terminal opens it. In tmux, turn links on with
  `set -as terminal-features ",*:hyperlinks"`.
- A pull request shows as soon as the tool that created it returns, also in a
  subagent.
- No model is involved. A result that holds a pull request URL counts as a creation
  if GitHub dates the pull request after the start of that tool call.
- A pull request from before the plugin was loaded does not show.
- The list is saved with the session. It survives a resume, and `/clear` removes it.
- A run without a person, such as `claude -p`, follows nothing.

## OpenCode

Click any line of an entry to open the PR in the terminal client's default browser.

Install with OpenCode 2.6.7 or later:

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-github-pullrequests'
```

On Linux, the terminal client uses `xdg-open`.

The sidecar uses OpenCode's default model to recognize successful PR creation
from tool results containing a GitHub PR URL. To choose a different model, set
plugin options in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "github:Vortiago/Verktoykasse#main::path:opencode-github-pullrequests",
      "options": { "model": "provider/model", "effort": "low" }
    }
  ]
}
```

Replace `provider/model` with a model available in OpenCode. Omit `effort` to
use the model's default, or set it to a supported variant.

After a reload, the sidecar checks the last 15 minutes of results in recently
updated sessions, including their subagents. It also retries unfinished looks
if their results are still in OpenCode's context.

The session's PRs and sent notices survive server restarts.

## Updates

The monitor checks tracked PRs about once a minute. It sends review
activity and failing checks to the next model step, or resumes the main session
if it is idle. Every submitted review counts, also an approval, and so
does a comment that the session itself posts.
A merged PR is final, so the monitor stops checking it.
