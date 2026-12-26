// Puts another compaction prompt in the request OpenCode is about to send. OpenCode has no setting
// for its prompt, and adds it after the `compaction` hook, so the request itself is the only place.

/**
 * OpenCode 2.6.7's prompt, by its first and last words. It opens in one way for a first compaction,
 * and in another to update an earlier one. An OpenAI-compatible request joins neighbouring user
 * messages, so a system update can stand before the prompt, and a reminder after it.
 */
const KNOWN_PROMPT = new RegExp(
  "^(?:You MUST summarize the conversation above into a structured summary" +
    "|Update the existing checkpoint in the conversation above)" +
    "[^]*?(?:Do not include a preamble, explanation, or other commentary\\.|$(?![^]))",
  "m",
);

/**
 * @param {string} body the JSON body of the request
 * @param {string} prompt
 * @returns {string | undefined} nothing when OpenCode's prompt is not found, for example because an
 *   update changed its wording
 */
export function replacePrompt(body, prompt) {
  const request = parse(body);
  const messages = request?.messages ?? request?.input;
  if (!Array.isArray(messages)) return;
  // Only the user messages at the end: an older one that quotes the prompt belongs to the user.
  const lastOther = messages.findLastIndex((message) => message?.role !== "user");
  for (const message of messages.slice(lastOther + 1).toReversed()) {
    if (replaceIn(message, "content", prompt)) return JSON.stringify(request);
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content.toReversed()) {
      if (replaceIn(part, "text", prompt)) return JSON.stringify(request);
    }
  }
  return;
}

/**
 * @param {any} holder
 * @param {string} key
 * @param {string} prompt
 */
function replaceIn(holder, key, prompt) {
  const text = holder?.[key];
  if (typeof text !== "string" || !KNOWN_PROMPT.test(text)) return false;
  // A function, because `$` has a meaning in a replacement string.
  holder[key] = text.replace(KNOWN_PROMPT, () => prompt);
  return true;
}

/** @param {string} body */
function parse(body) {
  try {
    return JSON.parse(body);
  } catch {
    return; // A body that is not JSON holds no prompt this can replace.
  }
}
