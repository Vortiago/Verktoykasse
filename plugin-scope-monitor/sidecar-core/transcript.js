// canonical source: sidecar-core/transcript.js@39dda59 sha256:1b75e9a36b3c8cb2657cf27cf51cda88190a414d99a0c532b7eb87416bb7efbe - @generated vendored copy, do not edit here
// The text a sidecar reads: which messages are new, and how they look in a prompt.

/** @typedef {import("./sidecar.js").Message} Message */

/** How much of one message a job reads. */
export const MESSAGE_CHARS = 6_000;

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
    unread: complete.filter((message) => !message.contextOnly && !seen.has(message.id)),
    earlier: complete.filter((message) => message.contextOnly || seen.has(message.id)),
  };
}

/**
 * The oldest messages that fit in `maxChars` together, and always at least one.
 * @param {Iterable<Message>} messages
 * @param {number} maxChars
 */
export function takeBatch(messages, maxChars) {
  if (maxChars === Infinity) return [...messages];
  const batch = [];
  let left = maxChars;
  for (const message of messages) {
    left -= labelFor(message).length + message.text.length;
    if (left < 0 && batch.length) break;
    batch.push(message);
  }
  return batch;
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
  return `${text}\n\n(${omitted} older ${omitted === 1 ? "message" : "messages"} left out)`;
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
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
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
