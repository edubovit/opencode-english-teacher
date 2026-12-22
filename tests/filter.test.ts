import assert from "node:assert/strict"
import { test } from "node:test"
import { prepareText, safeText } from "../src/filter.ts"

test("excludes empty, code, quoted and non-Latin input before generation", () => {
  for (const text of ["", "  ", "```js\nconst x = 'bad English';\n```", "~~~\nSome copied English.\n~~~",
    "> Quoted errors are not mine.", "    const x = true", "Исправь этот текст.", "你好世界", "https://example.com", "`variableName`", "<pre>Some error.</pre>",
    '{"message":"There is errors"}', '["There is errors"]', 'const x = "There is errors"', 'Error: Request is fails', "src/main.ts"]) {
    assert.equal(prepareText(text), "", JSON.stringify(text))
  }
})

test("filters blocks and technical tokens while retaining surrounding original prose", () => {
  const text = prepareText("I has a problem.\n```ts\n// copied error\nconst x = 1\n```\nPlease check `getValue` at https://example.com.\n> Another quoted error\nINFO some log\nTraceback (most recent call last):\n\nThe result are wrong.")
  assert.match(text, /I has a problem/)
  assert.match(text, /The result are wrong/)
  assert.match(text, /Please check \[omitted\] at \[omitted\]/)
  for (const excluded of ["copied error", "const x", "getValue", "https://", "quoted error", "INFO", "Traceback"]) {
    assert.equal(text.includes(excluded), false, excluded)
  }
})

test("isolates complete JSON objects and arrays on their own lines", () => {
  for (const block of [
    '{"message":"Copied words."}',
    '  [ "Copied words.", {"ok": true} ]  ',
    '{\n  "data": [null, -1.2e+3,\n\n  {"message": "brackets ] } and \\"quotes\\""}]\n}',
    '[\n  {"text": "a literal <pre> tag"},\n  "Copied words."\n]\n{"more":"Other words."}',
  ]) {
    assert.equal(prepareText(`This are mine.\n${block}\nWhat I should do?`), "This are mine.\n\nWhat I should do?")
  }
})

test("JSON detection preserves malformed fragments, Markdown and inline examples", () => {
  const prose = 'I wrote {"example": true} here.\n[This are mine]\n{"bad": "Still mine",}\n{"fragment":\nMore prose.'
  assert.equal(prepareText(prose), prose)
  assert.equal(prepareText('["My notes"](manual)\n- First item.\n  [Read this][ref]\n[omitted] today.'),
    '"My notes"\n- First item.\n  Read this\n[omitted] today.')
  assert.equal(prepareText('- My list.\n    {"text":"Copied words."}\n    My continuation.'), "- My list.\n\n    My continuation.")
  assert.equal(prepareText('Check `before\n{"text":"Some code"}\nafter` today.'), "Check [omitted] today.")
})

test("omits email addresses while preserving surrounding words and punctuation", () => {
  assert.equal(prepareText("First.Last+private_tag@sub.example.org"), "")
  assert.equal(prepareText("Please email first.last+tag@example.com, or me@team.example."), "Please email [omitted], or [omitted].")
  assert.equal(prepareText("Send to 'o'brien@example.org' today."), "Send to '[omitted]' today.")
  assert.equal(prepareText("Ask [my team](mailto:me@example.com) about `me@example.com`."), "Ask my team about [omitted].")
})

test("keeps quoted paths with spaces and URL query values out of the selected prose", () => {
  for (const file of ["C:\\Users\\Test Person\\draft report.md", "/mnt/shared folder/private report.md", "../private file.txt"]) {
    assert.equal(prepareText(`Read "${file}" carefully.`), 'Read "[omitted]" carefully.')
    assert.equal(prepareText(`Look at '${file}' again.`), "Look at '[omitted]' again.")
  }
  for (const uri of ["ssh://user@example.com:2333/private", "file:///C:/Users/Test%20Person/photo.png",
    "git+https://user@example.com/repo", "api.example.com/v1?token=PRIVATE", "/route?name=PRIVATE#id",
    "api.example.com:8443/path?token=PRIVATE", "example.com?token=PRIVATE", "mailto:me@example.com?subject=PRIVATE"]) {
    assert.equal(prepareText(`Please check ${uri} today.`), "Please check [omitted] today.")
  }
  assert.equal(prepareText("They say 'this are wrong' today."), "They say 'this are wrong' today.")
})

test("ignores indented or colorized terminal output, including standalone logs", () => {
  const logs = [
    "  [ERROR] failed to write",
    "\u001b[1;31mERROR: failed to write\u001b[0m",
    "  2026-12-10 11:10:12.123 ERROR failed to write",
    "  PS C:\\test> npm run build",
  ].join("\n")
  assert.equal(prepareText(logs), "")
  assert.equal(prepareText(`This command are failing.\n${logs}\nWhat I should change?`),
    "This command are failing.\n\nWhat I should change?")
  assert.equal(prepareText("I see \u001b[32mgreen\u001b[0m text."), "I see green text.")
  assert.equal(prepareText("Check \\\\server\\share\\folder now."), "Check [omitted] now.")
})

test("strips OSC 8 hyperlink metadata and retains the visible label", () => {
  for (const [open, end] of [["\u001b]", "\u001b\\"], ["\u001b]", "\u0007"], ["\u009d", "\u009c"]]) {
    const text = `Read ${open}8;id=private;https://example.com/a;b${end}this guide${open}8;;${end} today.`
    assert.equal(safeText(text), "Read this guide today.")
    assert.equal(prepareText(text), "Read this guide today.")
  }
})

test("pasted terminal titles, clipboard commands and cursor movements do not expose hidden text or logs", () => {
  const terminal = [
    "\u001b]0;Private terminal title\u001b\\",
    "\u009d52;c;Q2xpcGJvYXJk\u009c",
    "\u001b[2K\u001b[1GERROR: private diagnostic\u001b[0m",
    "\u009b?25lWARN: copied output\u009b?25h",
  ].join("\n")
  assert.equal(prepareText(terminal), "")
  assert.equal(prepareText(`I has an issue.\n${terminal}\nPlease help.`), "I has an issue.\n\nPlease help.")
})

test("keeps Markdown lists, mixed-language English, and original link labels", () => {
  const text = "# My request\n- This are wrong.\n    - It have a nested list.\nСделай это.\nPlease fixes this.\nRead [the guide](https://example.com)."
  const prepared = prepareText(text)
  assert.match(prepared, /My request/)
  assert.match(prepared, /This are wrong/)
  assert.match(prepared, /It have a nested list/)
  assert.match(prepared, /Please fixes this/)
  assert.match(prepared, /Read the guide/)
  assert.equal(prepared.includes("Сделай"), false)
  assert.equal(prepared.includes("example.com"), false)
})

test("preserves original list continuation paragraphs and discussion of output", () => {
  const list = "- I has a question.\n\n    This continuation are my own prose.\n    - Nested item.\n\n    This paragraph belong to the first item."
  assert.equal(prepareText(list), list)
  const questions = "The log output are wrong:\n- Why it crash?\n- How I fix it?"
  assert.equal(prepareText(questions), questions)
  assert.equal(prepareText("- A list.\n\n        const x = 'copied';"), "- A list.")
})

test("keeps list continuations but excludes nested fenced and indented examples", () => {
  for (const fence of ["~~~", "```"]) {
    const list = `- First.\n    ${fence}text\n    Copied line.\n\n    More copied text.\n    ${fence}\n    This are mine.`
    assert.equal(prepareText(list), "- First.\n\n    This are mine.")
  }
  const nested = "- A list.\n  - Another.\n\n  Back to the parent."
  assert.equal(prepareText(`${nested}\n\n      Private indented code.`), nested)
  for (const example of [
    "  ~~~md\n    ~~~\nPrivate words.\n  ~~~",
    "    ~~~\n\n~~~\nPrivate words.\n~~~",
    "    - ~~~\n\n~~~\nPrivate words.\n~~~",
    "~~~\n\t~~~\nPrivate words.\n~~~",
  ]) {
    assert.equal(prepareText(`${example}\nWhy does this fail?`), "Why does this fail?")
  }
})

test("explicit copied passages and diffs stop at a blank separator", () => {
  assert.equal(prepareText("Copied from documentation:\nThis are copied.\n\nMy question are here."), "My question are here.")
  assert.equal(prepareText("diff --git a/x b/x\n--- a/x\n+++ b/x\n+wrong words\n\nPlease fixes this."), "Please fixes this.")
})

test("filters standalone unified diffs even when their first hunk is not the first line", () => {
  const patch = "--- original.txt\n+++ revised.txt\n@@ -1 +1 @@\n-This are old\n+This are new"
  assert.equal(prepareText(patch), "")
  assert.equal(prepareText(`Please checks this.\n${patch}\n\nThese changes looks fine.`), "Please checks this.\n\nThese changes looks fine.")
})

test("inline code with shorter backtick runs does not expose its contents", () => {
  assert.equal(prepareText("This are ``a ` private words ` b`` today."), "This are [omitted] today.")
  assert.equal(prepareText("``a ` private words ` b``"), "")
  assert.equal(prepareText("An unmatched ` tick before ``some code``."), "An unmatched ` tick before [omitted].")
})

test("filters multiline inline code within a paragraph, not across separate paragraphs", () => {
  assert.equal(prepareText("I wrote `two words\nfrom code` today."), "I wrote [omitted] today.")
  assert.equal(prepareText("``first line\n` still code `\nlast line``"), "")
  const prose = "An unmatched ` here.\n\nNext paragraph has `another one."
  assert.equal(prepareText(prose), prose)
  assert.equal(prepareText("- Explain the literal ` character.\n- Run `draft notes` today."),
    "- Explain the literal ` character.\n- Run [omitted] today.")
  assert.equal(prepareText("I copied `first phrase\nINFO sample\nlast phrase` today."), "I copied [omitted] today.")
  assert.equal(prepareText("Look at `before\n[guide]:\n/guide\nafter` please."), "Look at [omitted] please.")
})

test("HTML and Markdown delimiters inside a code block do not change its extent", () => {
  assert.equal(prepareText("```html\n<pre>\n```\nMy own sentence are here."), "My own sentence are here.")
  assert.equal(prepareText("<pre>\n```text\n</pre>\nMy own sentence are here."), "My own sentence are here.")
  assert.equal(prepareText("Copied from source:\n<pre>\n\nexample\n</pre>\nstill copied.\n\nMy own words."), "My own words.")
  assert.equal(prepareText("- My question.\n  ```txt\n  Example.\n  ```\n    This continuation is mine."),
    "- My question.\n\n    This continuation is mine.")
  assert.equal(prepareText("- ```text\n  Draft notes.\n  ```\n- My question."), "- My question.")
  assert.equal(prepareText("Please type `echo '<pre>'` then continue."), "Please type [omitted] then continue.")
  assert.equal(prepareText("Check `<code>` please.\n- My other sentence."), "Check [omitted] please.\n- My other sentence.")
  assert.equal(prepareText("Check ``some code\n`<code>`\nmore code`` please."), "Check [omitted] please.")
  assert.equal(prepareText("``` inline snippet ```\nMy own words."), "My own words.")
  assert.equal(prepareText("```example `tag`\nCopied text.\n```\nMy own words."), "My own words.")
})

test("reference link definitions are metadata, not authored prose", () => {
  assert.equal(prepareText('My request are here.\n[api]: /internal/report "reference title"'), "My request are here.")
  assert.equal(prepareText("Read [the guide]."), "Read [the guide].")
  assert.equal(prepareText('[guide]:manual "Draft title"'), "")
  assert.equal(prepareText('[guide]: /team/manual\n  "Draft title"\nMy own words.'), "My own words.")
  assert.equal(prepareText('[guide]:\n  /team/manual\n  "Draft title"\nMy own words.'), "My own words.")
  assert.equal(prepareText("This are [my guide][private ref].\n[private ref]: https://example.com"), "This are my guide.")
  assert.equal(prepareText('[`guide`]: /guide "Private title"'), "")
  assert.equal(prepareText("`npm test`: Why does this fail?"), "[omitted]: Why does this fail?")
})

test("omits Markdown image descriptions and link metadata with parentheses", () => {
  assert.equal(prepareText('![Private description](file:///report_(1).jpg "File title")'), "")
  assert.equal(prepareText('See ![Private description][image] below.\n[image]: /image.png'), "See [omitted] below.")
  assert.equal(prepareText('Read [the notes](https://example.com/a_(b) "Hidden (title)") today.'), "Read the notes today.")
  assert.equal(prepareText("Read [the notes](file(1).pdf) today."), "Read the notes today.")
})

test("removes link titles and image descriptions across soft line breaks", () => {
  assert.equal(prepareText('Please read [link](https://a.com/report\n"Title to omit") today.'), "Please read link today.")
  assert.equal(prepareText("This ![private\nimage](http://a.b) is mine."), "This [omitted] is mine.")
  assert.equal(prepareText("See ![private\n`image`][ref] here.\n[ref]: /img.png"), "See [omitted] here.")
  assert.equal(prepareText("See ![private\n`file`\nimage](http://a.b) today."), "See [omitted] today.")
  assert.equal(prepareText("See ![private\n`file`\nimage][ref] below."), "See [omitted] below.")
  assert.equal(prepareText('- Read [the `draft`\n  notes](guide\n  "Private title") today.\n- Next item.'),
    "- Read the [omitted]\n  notes today.\n- Next item.")
})

test("link delimiters do not pair across separate blocks or reference definitions", () => {
  for (const text of [
    "First ![dangling\n\nAnother](manual) paragraph.",
    "- First ![dangling\n- Another](manual) item.",
    "First ![dangling\n# Another](manual) section.",
  ]) assert.equal(prepareText(text), text)
  for (const block of ["> Quoted words.", '[guide]:\n  /guide\n  "Private title"', "```\nexample\n```"]) {
    assert.equal(prepareText(`First ![dangling\n${block}\nAnother](manual) line.`), "First ![dangling\n\nAnother](manual) line.")
  }
})

test("keeps link prose around inline code, nested brackets and images", () => {
  assert.equal(prepareText('Read [the `draft` notes](manual "Private title") today.'), "Read the [omitted] notes today.")
  assert.equal(prepareText("Read [the [draft] notes][private ref] today."), "Read the [draft] notes today.")
  assert.equal(prepareText("Read [the ![private](icon.png) notes](manual) today."), "Read the [omitted] notes today.")
  assert.equal(prepareText("Read [the `draft` notes][private ref] today."), "Read the [omitted] notes today.")
})

test("omits entire images even when descriptions contain Markdown", () => {
  for (const description of ["a `draft` photo", "a [draft] photo", "a [draft](notes.pdf) photo", "a [draft][ref] photo"]) {
    assert.equal(prepareText(`See ![${description}](report.png "Private title") below.`), "See [omitted] below.")
    assert.equal(prepareText(`See ![${description}][private ref] below.`), "See [omitted] below.")
  }
})

test("handles nested and escaped delimiters without losing the text after a link", () => {
  assert.equal(prepareText("Read [notes](file_(edition_(2)).pdf) today."), "Read notes today.")
  assert.equal(prepareText("Read [notes](file\\)name.pdf) today."), "Read notes today.")
  assert.equal(prepareText('See ![private \\] photo](img.png "part) two") below.'), "See [omitted] below.")
  assert.equal(prepareText('Try this (e.g. "read [the notes](manual)") today.'), 'Try this (e.g. "read the notes") today.')
  assert.equal(prepareText("Read [unfinished and [the notes](file) today."), "Read [unfinished and the notes today.")
})

test("does not mistake adjacent omitted spans for reference links", () => {
  assert.equal(prepareText("Read [this]`snippet` now."), "Read [this][omitted] now.")
  assert.equal(prepareText("Read `snippet`[this](file) now."), "Read [omitted]this now.")
  assert.equal(prepareText("Read `snippet`[this][ref] now."), "Read [omitted]this now.")
})

test("an adjacent bracketed note does not consume an inline link as a reference", () => {
  assert.equal(prepareText("Read [draft][the guide](manual) today."), "Read [draft]the guide today.")
  assert.equal(prepareText('Read [draft][the `new` guide](manual "Private title") today.'), "Read [draft]the [omitted] guide today.")
})

test("removed source regions keep surrounding phrases separate", () => {
  assert.equal(prepareText("I has this\n> Some copied text\nthat works."), "I has this\n\nthat works.")
  assert.equal(prepareText("[This are not JSON]"), "[This are not JSON]")
})

test("unclosed and nested fences do not expose copied text", () => {
  assert.equal(prepareText("Please fixes this.\n````md\n```\nQuoted mistakes.\n```\n````"), "Please fixes this.")
  assert.equal(prepareText("```\nEverything here is source text."), "")
  assert.equal(prepareText("```text\n```js\nThese words is copied.\n```"), "")
})

test("sanitizes terminal controls and normalizes line endings", () => {
  assert.equal(safeText("a\u001bb\u202ec\r\nd"), "abc\nd")
})

test("handles long malformed input within the message limit", { timeout: 1_000 }, () => {
  assert.equal(prepareText("[".repeat(64_000)), "")
  assert.equal(prepareText("[\n".repeat(32_000)), "")
  assert.equal(prepareText("a".repeat(63_999) + "@").length, 64_000)
  assert.equal(safeText("\u009d8;;".repeat(16_000)).length, 48_000)
  assert.equal(prepareText(".".repeat(64_000)), "")
  assert.equal(prepareText("a".repeat(64_000)).length, 64_000)
  assert.equal(prepareText("[x](".repeat(16_000)).length, 64_000)
  assert.equal(prepareText("[x](\n".repeat(12_800)).length, 63_999)
  assert.equal(prepareText("<pre>".repeat(12_800)), "")
  assert.equal(prepareText("<pre ".repeat(12_800)).length, 63_999)
  const deep = "[".repeat(31_996) + "notes" + "]".repeat(31_996)
  assert.equal(prepareText(`${deep}(x)`), deep.slice(1, -1))
  assert.equal(prepareText("![x](".repeat(12_799) + ")"), "![x](".repeat(12_798) + "[omitted]")
})
