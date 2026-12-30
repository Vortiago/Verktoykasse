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
