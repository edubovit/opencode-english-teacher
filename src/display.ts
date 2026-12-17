// Compare corrections exactly as the terminal presents them.
export function displayText(value: string, limit?: number): string {
  const line = value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/gu, " ")
    .replace(/\s+/gu, " ").trim()
  if (limit === undefined || line.length <= limit) return line
  // Avoid splitting a surrogate pair or retaining a long message behind a short slice in Bun.
  return Array.from(line.slice(0, limit).replace(/[\ud800-\udbff]$/u, "")).join("")
}
