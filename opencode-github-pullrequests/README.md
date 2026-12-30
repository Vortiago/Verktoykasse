# opencode-github-pullrequests

Follow the GitHub pull requests your OpenCode session creates. The sidebar shows
each as **open**, **draft**, **merged**, or **abandoned** (closed without merging).
Each entry shows its state and number above the title. Long titles wrap. Click
any line of the entry to open the PR in the terminal client's default browser.

Install with OpenCode 2.6.7 or later:

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-github-pullrequests'
```

Authenticate `gh` on the OpenCode server with access to the repositories you
use. On Linux, the terminal client uses `xdg-open`.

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

The monitor uses `gh` to check tracked PRs about once a minute. It sends review
activity and failing checks to the next model step, or resumes the main session
if it is idle.
The session's PRs and sent notices survive server restarts.
