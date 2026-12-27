import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import rehypeSanitize from "rehype-sanitize"
import remarkGfm from "remark-gfm"
import { describe, expect, it } from "vitest"
import { markdownSanitizeSchema, normalizeLinkHref, remarkLiteralHtml } from "../src/web/markdownEditing"
import { createTitlePreview } from "../src/web/titlePreview"
import { rehypeTitleFormatting } from "../src/web/titleSourceMap"

function reference(source: string) {
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    children: source,
    allowedElements: ["p", "strong", "em", "del", "code", "a", "br", "mark", "span"],
    remarkPlugins: [remarkGfm, remarkLiteralHtml],
    rehypePlugins: [rehypeTitleFormatting, [rehypeSanitize, markdownSanitizeSchema]],
    unwrapDisallowed: true,
    components: {
      p: ({ children }) => createElement("span", null, createElement("span", { className: "nodeTitleInlineText" }, children)),
      a: ({ children, href }) => createElement("a", {
        className: "nodeTitleLink", href: href ? normalizeLinkHref(href) : undefined
      }, children)
    }
  }))
}

describe("virtual outline previews", () => {
  const render = createTitlePreview()
  it.each([
    "参见 [**讲义**](https://example.org/lesson/1) 和 www.example.org",
    "A &amp; B \\*word\\* **😀中文**",
    "{{color:red}}重要{{/color}} ==标记== ~~旧内容~~",
    "**A *B* C**  \nsecond\n\nthird",
    "> nested [text](//example.org)\n\n- [x] todo",
    "[unsafe](javascript:alert(1)) <b>literal</b> ![image](https://example.org/img)",
    "[unsafe](data:text/html,hello) <script>alert(1)</script>",
    "    code & text",
    "| a | b |\n|---|---|\n| 1 | 2 |"
  ])("preserves sanitized output and source offsets for %s", source => {
    const element = render(source)
    expect(renderToStaticMarkup(element)).toBe(reference(source))
    expect(render(source)).toBe(element)
  })

  it("scopes previews to the workspace and exact source", () => {
    const title = "[same](https://example.org)"
    expect(render(title)).not.toBe(createTitlePreview()(title))
    expect(render(title)).not.toBe(render(" " + title))
    expect(renderToStaticMarkup(render("[same](https://other.org)"))).toContain('href="https://other.org"')
  })

  it("limits both entry count and total source length and skips huge titles", () => {
    const preview = createTitlePreview()
    const recent = preview("**recent**")
    const oldest = preview("**oldest**")
    for (let i = 0; i < 126; i++) preview("**" + i + "**")
    expect(preview("**recent**")).toBe(recent)
    preview("**next**")
    expect(preview("**oldest**")).not.toBe(oldest)
    for (let i = 0; i < 18; i++) preview("**" + "x".repeat(1900) + i + "**")
    expect(preview("**recent**")).not.toBe(recent)
    const large = "**" + "x".repeat(2048) + "**"
    expect(preview(large)).not.toBe(preview(large))
  })
})
