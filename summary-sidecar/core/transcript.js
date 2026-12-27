// canonical source: tasklist-sidecar/core/transcript.js@538493c sha256:795f8d5f4658866a38764d807e5616536a3e456f768b4025a5ebb93230591795 - vendored copy, do not edit here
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
    isComplete: firstIncomplete === -1,
    unread: complete.filter((message) => !seen.has(message.id)),
    earlier: complete.filter((message) => seen.has(message.id)),
  };
}

/**
 * The oldest messages that fit in `maxChars` together, and always at least one.
 * @param {readonly Message[]} messages
 * @param {number} maxChars
 */
export function takeBatch(messages, maxChars) {
  let left = maxChars;
  const end = messages.findIndex((message, index) => {
    left -= labelFor(message).length + message.text.length;
    return left < 0 && index > 0;
  });
  return messages.slice(0, end === -1 ? messages.length : end);
}

/** @param {Message} message */
const labelFor = (message) => `[${message.role}]\n`;

/**
 * Keeps the newest messages that fit in `maxChars`, and says how many it left out.
 * @param {readonly Message[]} messages
 * @param {number} maxChars
 */
export function formatTranscript(messages, maxChars) {
  const { omitted, text } = transcriptExcerpt(messages, maxChars);
  if (!omitted) return text;
  return `(${omitted} older ${omitted === 1 ? "message" : "messages"} left out)\n\n${text}`;
}

/**
 * The omitted count identifies the first included message without searching untrusted text.
 * @param {readonly Message[]} messages
 * @param {number} maxChars
 */
export function transcriptExcerpt(messages, maxChars) {
  /** @type {string[]} */
  const blocks = [];
  let left = maxChars;
  for (const message of messages.toReversed()) {
    const label = labelFor(message);
    const block = label + message.text;
    if (block.length > left && blocks.length > 0) break;
    blocks.unshift(label + shorten(message.text, left - label.length));
    left -= block.length;
  }
  return { omitted: messages.length - blocks.length, text: blocks.join("\n\n") };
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
