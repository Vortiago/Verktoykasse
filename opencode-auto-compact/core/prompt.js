// Puts another compaction prompt in the request OpenCode is about to send. OpenCode has no setting
// for its prompt, and adds it after the `compaction` hook, so the request itself is the only place.

/** How OpenCode 2.6.7 opens its prompt: for a first compaction, and to update an earlier one. */
const OPENINGS = [
  "You MUST summarize the conversation above into a structured summary",
  "Update the existing checkpoint in the conversation above",
];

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
  // From the end, because the conversation may quote the prompt.
  for (const message of messages.toReversed()) {
    if (replaceIn(message, "content", prompt)) return JSON.stringify(request);
    if (!Array.isArray(message?.content)) continue;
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
  if (typeof text !== "string" || !OPENINGS.some((opening) => text.startsWith(opening))) return false;
  holder[key] = prompt;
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
