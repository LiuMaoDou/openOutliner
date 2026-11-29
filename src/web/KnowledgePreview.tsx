import { memo } from "react"
import ReactMarkdown, { defaultUrlTransform, type UrlTransform } from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkHighlight from "./knowledgeHighlight"

const safeMarkdownUrl: UrlTransform = (url, key, node) => {
  if (key === "src" && node.tagName === "img" &&
    /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) return url
  return defaultUrlTransform(url)
}

export const KnowledgePreview = memo(function KnowledgePreview({ content }: { content: string }) {
  return <div className="knowledgeMarkdown">
    <ReactMarkdown remarkPlugins={[remarkGfm, remarkHighlight]} urlTransform={safeMarkdownUrl}
      components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> }}>
      {content}
    </ReactMarkdown>
  </div>
})
