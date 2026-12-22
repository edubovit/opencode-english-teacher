export const omitted = "[omitted]"

// safeText strips NUL from input. Until paragraphs are selected, distinguish a
// removed block (a hard boundary) from an inline example inside a link label.
const removedBlock = "\0"
const controls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu
// Remove whole terminal sequences before stripping individual controls. OSC
// includes window titles, clipboard data and the destination of a hyperlink.
const osc = /(?:\u001b\]|\u009d)[^\u0000-\u001f\u007f-\u009f]*(?:\u0007|\u001b\\|\u009c)/gu
const csi = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/gu

export function safeText(text: string): string {
  return text.replace(/\r\n?/g, "\n")
    .replace(osc, "")
    .replace(csi, "")
    .replace(controls, "")
}

const listMarker = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/u
const quoteIntro = /^\s*(?:(?:copied|pasted|quoted)(?: (?:text|excerpt))?(?: from .+)?|excerpt(?: from .+)?|stack trace|log output|terminal output):\s*$/iu

function columns(prefix: string) {
  return prefix.replaceAll("\t", "    ").length
}

function listPosition(line: string, indents: number[]) {
  const indent = columns(line.match(/^[ \t]*/u)![0])
  while (indents.length && indent < indents.at(-1)!) indents.pop()
  const parent = indents.at(-1) ?? 0
  if (indent >= parent + 4) return { base: parent, indentedCode: true }
  const marker = line.match(listMarker)
  if (marker) indents.push(columns(marker[0]))
  return { base: indents.at(-1) ?? 0, indentedCode: false }
}

// Scan disjoint candidates once. Only JSON.parse can confirm a whole block;
// a bracketed Markdown label or a malformed example must keep its prose.
function withoutJsonBlocks(text: string): string {
  const opening = /^[ \t]*[{[]/gmu
  const token = /[{}[\]]|"(?:[^"\\\n]|\\.)*"|true|false|null|[-+\d.eE,: \t\n]+/uy
  const lineEnd = /[ \t]*(?:\n|$)/uy
  let cursor = 0
  let result = ""
  while (opening.test(text)) {
    const start = opening.lastIndex - 1
    let end = opening.lastIndex
    let depth = 1
    while (depth) {
      token.lastIndex = end
      if (!token.test(text)) break
      if (text[end] === "{" || text[end] === "[") depth++
      if (text[end] === "}" || text[end] === "]") depth--
      end = token.lastIndex
    }
    opening.lastIndex = end
    lineEnd.lastIndex = end
    if (depth || !lineEnd.test(text)) continue
    try {
      JSON.parse(text.slice(start, end))
    } catch {
      continue
    }
    // Keep multiline inline code and link labels intact until Markdown is processed.
    result += text.slice(cursor, start) + omitted
    cursor = end
  }
  return result + text.slice(cursor)
}

// Pair equal-length runs once, even when shorter runs appear inside a code span.
function replaceInlineCode(paragraph: string, replace: (span: string) => string = () => omitted): string {
  if (!paragraph.includes("`")) return paragraph
  const runs = Array.from(paragraph.matchAll(/`+/g))
  const next = new Map<number, number>()
  const closing = new Array<number | undefined>(runs.length)
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i][0].length
    closing[i] = next.get(length)
    next.set(length, i)
  }
  let result = ""
  let cursor = 0
  for (let i = 0; i < runs.length; i++) {
    const end = closing[i]
    if (end === undefined) continue
    const start = runs[i].index
    result += paragraph.slice(cursor, start)
    cursor = runs[end].index + runs[end][0].length
    result += replace(paragraph.slice(start, cursor))
    i = end
  }
  return result + paragraph.slice(cursor)
}

function withoutCodeBlocks(text: string): string {
  // Hide literal tags in inline examples without breaking a surrounding multiline code span.
  text = text.replace(/^.*<(?:pre|code)\b.*$/gimu, line => replaceInlineCode(line, span => span.replaceAll("<", " ")))
  const opening = /^([ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)(`{3,}|~{3,})[^\n]*|<(pre|code)\b[^<>]*>/gimu
  const listIndents: number[] = []
  let cursor = 0
  let result = ""
  let match: RegExpExecArray | null
  while ((match = opening.exec(text))) {
    const before = text.slice(cursor, match.index)
    result += before
    for (const line of before.split("\n")) {
      if (line.trim()) listPosition(line, listIndents)
    }
    const [openingText, prefix = "", fence, tag] = match
    const position = fence ? listPosition(prefix, listIndents) : undefined
    const inline = fence?.startsWith("`") && openingText.includes(fence, prefix.length + fence.length)
    if (position?.indentedCode || inline) {
      result += openingText
      cursor = opening.lastIndex
      continue
    }
    const closing = fence
      ? new RegExp(`^([ \\t]*)${fence[0]}{${fence.length},}[^\\S\\n]*$`, "gmu")
      : new RegExp(`</${tag}\\s*>`, "giu")
    closing.lastIndex = opening.lastIndex
    let end = closing.exec(text)
    while (end && position && columns(end[1]) > position.base + 3) end = closing.exec(text)
    result += prefix + removedBlock
    cursor = end ? closing.lastIndex : text.length
    opening.lastIndex = cursor
  }
  return result + text.slice(cursor)
}

function replaceParagraphs(lines: string[], replace: (paragraph: string) => string): string[] {
  if (lines.length === 1) {
    lines[0] = replace(lines[0])
    return lines
  }
  const result: string[] = []
  const paragraph: string[] = []
  const flush = () => {
    if (paragraph.length === 1) result.push(replace(paragraph[0]))
    else if (paragraph.length) {
      for (const line of replace(paragraph.join("\n")).split("\n")) result.push(line)
    }
    paragraph.length = 0
  }
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed === removedBlock || /^\s*>|^ {0,3}#{1,6}(?:\s|$)/u.test(line) || quoteIntro.test(line)) {
      flush()
      result.push(replace(line))
    } else {
      if (listMarker.test(line)) flush()
      paragraph.push(line)
    }
  }
  flush()
  return result
}

// Index pairs once rather than searching to the end of the paragraph for each unmatched opener.
function delimiterEnds(line: string) {
  const ends = new Int32Array(line.length)
  const brackets: number[] = []
  const parentheses: number[] = []
  const title = /(?<=\s)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')(?=\s*\))/uy
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === "\\") {
      i++
    } else if (char === '"' || char === "'") {
      const opening = parentheses.at(-1)
      if (opening === undefined || line[opening - 1] !== "]") continue
      title.lastIndex = i
      if (title.test(line)) i = title.lastIndex - 1
    } else if (char === "[") {
      brackets.push(i)
    } else if (char === "(") {
      parentheses.push(i)
    } else if (char === "]" || char === ")") {
      const start = char === "]" ? brackets.pop() : parentheses.pop()
      if (start !== undefined) ends[start] = i
    }
  }
  return ends
}

function hasLinkSyntax(text: string) {
  return text.includes("](") || text.includes("][")
}

function linkLabels(line: string): string {
  if (!hasLinkSyntax(line)) return line
  const ends = delimiterEnds(line)
  const suffixes = new Map<number, number>()
  let result = ""
  let cursor = 0
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "]") {
      const end = suffixes.get(i)
      if (end === undefined) continue
      result += line.slice(cursor, i)
      i = end
      cursor = i + 1
      continue
    }
    if (line[i] !== "[" || !ends[i]) continue
    const close = ends[i]
    const target = close + 1
    const end = ends[target]
    if (!end) continue
    const marker = line.startsWith(omitted, i)
    if (line[target] === "[") {
      // Neither a placeholder nor the label of an adjacent inline link is a reference ID.
      if (marker || line.startsWith(omitted, target)) continue
      if (line[end + 1] === "(" && ends[end + 1]) continue
    }

    const image = line[i - 1] === "!"
    result += line.slice(cursor, image ? i - 1 : i)
    if (image || marker) {
      result += omitted
      i = end
    } else {
      // Keep reading the label: it may itself contain an image or an omitted span.
      suffixes.set(close, end)
    }
    cursor = i + 1
  }
  return result + line.slice(cursor)
}

const reference = /^ {0,3}\[[^\[\]]+\]:[ \t]*(\S.*)?$/u
const referenceDestination = /^[ \t]*(?:<[^<>]+>|\S+)(?:[ \t]+["'(].*)?[ \t]*$/u
const referenceTitle = /^\s*(?:"[^"]*"|'[^']*'|\([^()]*\))\s*$/u

function referenceLength(lines: string[], index: number): number {
  const line = lines[index]
  if (!line.includes("]:")) return 0
  const definition = line.replaceAll(omitted, "…").match(reference)
  if (!definition) return 0
  let length = 1
  if (!definition[1]) {
    if (!referenceDestination.test(lines[index + 1] ?? "")) return 0
    length++
  }
  if (referenceTitle.test(lines[index + length] ?? "")) length++
  return length
}

const email = /(?<![\p{L}\p{N}._%+'-])(?<quote>'?)(?:mailto:)?[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?:[?#/][^\s<>]+)?/giu
const quotedPath = /(["'])(?:[A-Za-z]:[\\/]|\\\\|\.{0,2}\/|~\/).*?\1/gu
const address = /(?:\b[A-Za-z][\w+.-]{0,31}:\/\/|www\.|(?<![\w.-])(?:[\w-]+\.)+[\w-]+(?::\d+)?[/?#]|\b[A-Za-z]:[\\/]|\\\\)[^\s<>]+/gu
const path = /(?:(?<!\w)(?:\.{0,2}\/|~\/)|(?<![\w.:/\\-])(?:[\w.-]+[/\\])+)[\w./\\-]+(?:[?#][^\s<>]*)?/gu
const identifier = /\b\w+(?:_\w+)+\b|\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/gu
const logLine = /^\s*(?:\d{4}-\d\d-\d\d[T ][\d:.+-]+|\[?(?:INFO|DEBUG|WARN(?:ING)?|ERROR|TRACE|FATAL)\]?[: ]|Traceback \(|File ".+", line \d+|at [\w.$]+\s*\(|(?:\w*Error|Exception):|(?:PS [^>]*>|\$)\s)/u
const codeLine = /^\s*(?:import .+ from ["']|(?:const|let|var) [\w$]+\s*=|(?:export )?(?:async )?function \w+\(|(?:class|def) \w+\s*[(:(])/u
const diffHeader = /^(?:diff --git |index [\da-f]+\.\.|@@ )/u

function selectProse(lines: string[]): string {
  // Keep a blank line for excluded regions so corrections cannot span them.
  let selected = new Array<string>(lines.length).fill("")
  const listIndents: number[] = []
  let skipUntilBlank = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed) {
      skipUntilBlank = false
      continue
    }
    if (trimmed === removedBlock) continue
    const definition = referenceLength(lines, index)
    if (definition) {
      index += definition - 1
      continue
    }
    const { indentedCode } = listPosition(line, listIndents)
    const unifiedDiff = line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")
    if (quoteIntro.test(line) || diffHeader.test(line) || unifiedDiff) skipUntilBlank = true
    if (skipUntilBlank || indentedCode || trimmed.startsWith(">") || logLine.test(line) || codeLine.test(line)) continue
    selected[index] = line.replaceAll(removedBlock, omitted)
  }

  // A soft line break can occur inside a link, but excluded source and references split paragraphs.
  if (selected.some(hasLinkSyntax)) selected = replaceParagraphs(selected, linkLabels)
  for (let index = 0; index < selected.length; index++) {
    if (!selected[index]) continue
    const prose = selected[index]
      .replace(quotedPath, `$1${omitted}$1`)
      .replace(email, `$<quote>${omitted}`)
      .replace(address, omitted)
      .replace(path, omitted)
      .replace(identifier, omitted)
    selected[index] = /\p{Script=Latin}/u.test(prose.replaceAll(omitted, "")) ? prose : ""
  }
  return selected.join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

export function prepareText(raw: string): string {
  const text = withoutCodeBlocks(withoutJsonBlocks(safeText(raw)))
  const lines = text.split("\n")
  return selectProse(text.includes("`") ? replaceParagraphs(lines, replaceInlineCode) : lines)
}
