// canonical source: sidecar-core/json-reply.js@676c48a sha256:6fcda7952d2f46ed94841ec9ebcd9274c3f9ef92dfb4d2d9e97ba4a23e7ce0ae - @generated vendored copy, do not edit here
// Reads the JSON object out of a model's reply. A small model adds a fence, a thinking block or a
// sentence around it.

const MAX_QUOTED_CHARS = 200;

/** @param {string} text @returns {Record<string, unknown>} */
export function parseJsonReply(text) {
  const answer = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  try {
    return JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1));
  } catch {
    throw new Error(`expected a JSON object, got ${JSON.stringify(text.slice(0, MAX_QUOTED_CHARS))}`);
  }
}
