// The text a sidecar reads: which messages are new, and how they look in a prompt.

/** @typedef {import("./sidecar.js").Message} Message */

const GAP = " … ";

/**
 * Splits at the first incomplete message. That message and the ones after it wait for a later look.
 * @param {readonly Message[]} messages
 * @param {ReadonlySet<string>} seen
 */
export function splitUnread(messages, seen) {
  const firstIncomplete = messages.findIndex((message) => !message.isComplete);
  const complete = firstIncomplete === -1 ? messages : messages.slice(0, firstIncomplete);
  return {
    unread: complete.filter((message) => !seen.has(message.id)),
    earlier: complete.filter((message) => seen.has(message.id)),
  };
}

/**
 * Keeps the newest messages that fit in `maxChars`, and says how many it left out.
 * @param {readonly Message[]} messages
 * @param {number} maxChars
 */
export function formatTranscript(messages, maxChars) {
  /** @type {string[]} */
  const blocks = [];
  let left = maxChars;
  for (const message of messages.toReversed()) {
    const label = `[${message.role}]\n`;
    const block = label + message.text;
    if (block.length > left && blocks.length > 0) break;
    blocks.unshift(label + shorten(message.text, left - label.length));
    left -= block.length;
  }
  const omitted = messages.length - blocks.length;
  if (omitted > 0) blocks.unshift(`(${omitted} older ${omitted === 1 ? "message" : "messages"} left out)`);
  return blocks.join("\n\n");
}

/**
 * Cuts the middle, because the end of a message or an output often holds the result.
 * @param {string} text
 * @param {number} maxChars
 */
export function shorten(text, maxChars) {
  if (text.length <= maxChars) return text;
  const kept = maxChars - GAP.length;
  const head = Math.ceil(kept / 2);
  return text.slice(0, head) + GAP + text.slice(text.length - (kept - head));
}
