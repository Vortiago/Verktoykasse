// Keep question text and options small enough to show in both conversations.
export function checkQuestion(input: unknown): { text: string, options: string[] } | undefined {
  if (!input || typeof input !== "object") return
  const { text, options } = input as { text?: unknown, options?: unknown }
  const valid = (value: unknown, limit: number): value is string =>
    typeof value === "string" && !!value.trim() && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value)
  if (!valid(text, 480) || !Array.isArray(options) || options.length < 2 || options.length > 6 ||
      !options.every(option => valid(option, 64))) return
  const labels = options.map(option => option.trim())
  if (new Set(labels.map(label => label.toLowerCase())).size !== labels.length) return
  return { text: text.trim(), options: labels }
}
