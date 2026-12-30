# opencode-github-pullrequests

Follow the GitHub pull requests your OpenCode session creates. The sidebar shows
each as **open**, **draft**, **merged**, or **abandoned** (closed without merging).
Click a row to open the pull request in the terminal client's default browser.

Install with OpenCode 2.6.7 or later:

```sh
opencode plugin add 'github:Vortiago/Verktoykasse#main::path:opencode-github-pullrequests'
```

Make `koishi/current` available in OpenCode and authenticate `gh` on the
OpenCode server with access to the repositories you use. On Linux, the terminal
client uses `xdg-open`.

The sidecar uses `koishi/current` at `low` effort to recognize successful
creations from tool results containing a GitHub PR URL. The monitor uses `gh`
to check tracked PRs about once a minute. It sends review activity and failing
checks to the next model step, or resumes the main session if it is idle.
The session's PRs and sent notices survive server restarts.
