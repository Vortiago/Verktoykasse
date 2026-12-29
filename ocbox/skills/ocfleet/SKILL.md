- `monitor "$OPENCODE_SESSION_ID"` lists your threads. Use only matching `worker` and `session` IDs.
- `spawn "$task"` starts a thread from committed `HEAD`. Keep both IDs per task. Request questions in plain text.
- `result "$worker"` returns the latest reply or error. For `null`, check again briefly without resending.
- `send "$worker" "$text"` answers a question or continues the same thread.
- `messages "$worker" "$OPENCODE_SESSION_ID" "$session"` reads the conversation.
- `destroy "$worker"` discards the thread and its files. Require explicit approval.

Start tasks only in trusted projects with an approved `OCBOX_CONFIG`. If unset, ask for the file path.
If the image is missing, review `.opencode/Containerfile` before `build`. Changes stay in the container.
