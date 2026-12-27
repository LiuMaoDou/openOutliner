import { toJsxRuntime } from "hast-util-to-jsx-runtime"
import { Fragment, jsx, jsxs } from "react/jsx-runtime"
import type { ReactElement } from "react"
import { defaultUrlTransform } from "react-markdown"
import rehypeSanitize from "rehype-sanitize"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import { unified } from "unified"
import { VFile } from "vfile"
import { isMarkdownThematicBreak, markdownSanitizeSchema, normalizeLinkHref, remarkLiteralHtml } from "./markdownEditing"
import { isLiteralTitle, rehypeTitleFormatting, simpleTitleRuns } from "./titleSourceMap"

// Reuse the frozen parser, with a separate source file and tree per title.
// Restrict the sanitizer to the inline elements supported by outline previews.
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkLiteralHtml)
  .use(remarkRehype)
  .use(rehypeTitleFormatting)
  .use(rehypeSanitize, {
    ...markdownSanitizeSchema,
    tagNames: ["p", "strong", "em", "del", "code", "a", "br", "mark", "span"]
  })
  .freeze()

function formattedTitle(source: string) {
  const runs = simpleTitleRuns(source)
  if (runs) return <span><span className="nodeTitleInlineText">
    {runs.map(({ text, start, tag: Tag }) => Tag
      ? <Tag key={start}><span data-source-start={start}>{text}</span></Tag>
      : <span key={start} data-source-start={start}>{text}</span>)}
  </span></span>

  const file = new VFile(source)
  const tree = parser.runSync(parser.parse(file), file)
  return toJsxRuntime(tree, {
    Fragment, jsx, jsxs,
    components: {
      a: ({ children, href }) => {
        const safe = href && defaultUrlTransform(href)
        const url = safe ? normalizeLinkHref(safe) : undefined
        return <a className="nodeTitleLink" href={url}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.preventDefault()
            event.stopPropagation()
            if (url) window.open(url, "_blank", "noopener,noreferrer")
          }}>{children}</a>
      },
      p: ({ children }) => <span><span className="nodeTitleInlineText">{children}</span></span>
    }
  })
}

// Virtual rows unmount on a fling. Only cache immutable preview elements,
// never editor state, DOM nodes, or handlers bound to a particular note.
export function createTitlePreview() {
  const cache = new Map<string, ReactElement>()
  let chars = 0
  return (source: string) => {
    if (isLiteralTitle(source) || isMarkdownThematicBreak(source)) {
      return <span><span className="nodeTitleInlineText">{source}</span></span>
    }
    if (source.length > 2048) return formattedTitle(source)
    const hit = cache.get(source)
    if (hit) {
      cache.delete(source)
      cache.set(source, hit)
      return hit
    }
    const preview = formattedTitle(source)
    cache.set(source, preview)
    chars += source.length
    while (cache.size > 128 || chars > 32768) {
      const oldest = cache.keys().next().value!
      cache.delete(oldest)
      chars -= oldest.length
    }
    return preview
  }
}
