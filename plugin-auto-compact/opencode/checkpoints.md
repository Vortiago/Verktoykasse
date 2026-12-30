# What survives compaction

[OpenCode 2.6.7](https://opencode.ai/docs/compaction) keeps a summary and recent
conversation. A long run of tools can fill that space. If everything fits,
[OpenCode keeps only the last exchange](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/compaction.ts#L1083-L1136).

- [History](history.ts) reads typed messages before compaction. OpenCode also
  [sends synthetic messages as user input](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/runner/to-llm-message.ts#L373-L386).
  Exclude sidecar reminders and [prompts from other sessions](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/cross-session.ts#L19-L22).
  A completed [question](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/question.ts#L98-L110)
  supplies the selected answers. Keep their descriptions separate from the answers.
- [The plugin](checkpoint.ts) saves one record per session in
  [OpenCode storage](https://opencode.ai/docs/build/plugins/server#storage).
  It keeps the current checkpoint and one attempt. Only a matching completed
  text checkpoint can use the quotes. A failed attempt leaves the current one usable.
  While loaded, the plugin removes the record on session deletion or native compaction.
- A [background summary](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/compaction.ts#L415-L474)
  stops before the first retained reply. OpenCode supplies later messages as
  [recent text](https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/session/history.ts#L295-L334).
  The plugin marks the gap. It cannot recover older quotes from before installation or from a parent session.
- Each set of quotes has up to 48,000 bytes. Smaller windows allow one byte per
  eight input tokens. User wording takes priority over assistant context.
  The generated summary has its own model limit.
- The [context and compaction hooks](https://opencode.ai/docs/build/plugins/server#model-requests)
  must send the same checkpoint, system instructions and tools for prompt cache reuse.
  Compare both requests at a local test provider. The final summary prompt and output limit can differ.
