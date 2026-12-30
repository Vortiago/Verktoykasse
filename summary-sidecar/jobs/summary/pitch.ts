// Validate the words and figures the reader sees, including those inside nested emphasis.
import { lexer, walkTokens } from "./vendor/marked.js"

// The prompt asks for fewer words. A pitch that is a little longer is better than none.
const MAX_WORDS = 250
// Leave room for technical terms and Markdown while bounding the input to the parser.
const MAX_CHARS = 2_500

export function visiblePitch(source: string) {
  let text = ""
  walkTokens(lexer(source), token => {
    switch (token.type) {
      case "paragraph":
      case "strong":
      case "em":
        return
      case "space":
        text += token.raw
        return
      case "list":
        if (!token.ordered) return
        break
      case "list_item":
        text += "\n"
        return
      case "text":
        if (token.tokens) return
        // A character reference such as &percnt; changes the visible measurement.
        if (/&(?:#\w+|[a-z]+);/i.test(token.text)) break
        text += token.text
        return
      case "escape":
      case "codespan":
        text += token.text
        return
    }
    throw new Error(`Unsupported Markdown in pitch: ${token.type}`)
  })
  return text.trim()
}

export function readPitch(value: unknown) {
  if (typeof value !== "string") throw new Error("Expected a pitch")
  const source = value.split(/\r\n?|\n/).map(line => line.replace(/\p{Cc}/gu, " ").trim())
    .join("\n").replace(/\n{3,}/g, "\n\n").trim()
  if (source.length > MAX_CHARS) throw new Error("The pitch is too long")
  const text = visiblePitch(source)
  if (!text) throw new Error("Expected a non-empty pitch")
  if (text.split(/\s+/).length > MAX_WORDS) throw new Error("The pitch is too long")
  return { text, pitch: source, ...(source === text ? {} : { markdown: true }) }
}
