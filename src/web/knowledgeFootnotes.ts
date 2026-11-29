import { Node } from "@tiptap/core"

// Marked treats a footnote definition as a link definition by default. Keep
// both the reference and its editable definition when existing notes autosave.
const labelAttribute = {
  default: "",
  parseHTML: (el: HTMLElement) => el.dataset.footnote ?? "",
  renderHTML: (attrs: { label: string }) => ({ "data-footnote": attrs.label })
}

export const FootnoteReference = Node.create({
  name: "footnoteReference",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes: () => ({ label: labelAttribute }),
  parseHTML: () => [{ tag: "sup[data-footnote]" }],
  renderHTML: ({ node, HTMLAttributes }) => ["sup", HTMLAttributes, node.attrs.label],
  markdownTokenizer: {
    name: "footnoteReference", level: "inline", start: "[^",
    tokenize(src) {
      const match = /^\[\^([^\]\n]+)\]/.exec(src)
      if (match) return { type: "footnoteReference", raw: match[0], label: match[1] }
    }
  },
  parseMarkdown: (token, h) => h.createNode("footnoteReference", { label: token.label }),
  renderMarkdown: node => `[^${node.attrs?.label}]`
})

export const FootnoteDefinition = Node.create({
  name: "footnoteDefinition",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes: () => ({ label: labelAttribute }),
  parseHTML: () => [{ tag: "aside[data-footnote]", contentElement: "div" }],
  renderHTML: ({ node, HTMLAttributes }) => ["aside", HTMLAttributes,
    ["sup", { contenteditable: "false" }, node.attrs.label], ["div", 0]],
  markdownTokenizer: {
    name: "footnoteDefinition", level: "block",
    start: src => src.search(/^ {0,3}\[\^[^\]\n]+\]:/m),
    tokenize(src, _tokens, h) {
      const match = /^ {0,3}\[\^([^\]\n]+)\]:[ \t]*([^\n]*(?:(?:\n[ \t]*(?=\n))*\n(?: {4}|\t)[^\n]*)*)/.exec(src)
      if (!match) return
      const content = match[2].replace(/\n(?: {4}|\t)/g, "\n")
      return { type: "footnoteDefinition", raw: match[0], label: match[1], tokens: h.blockTokens(content) }
    }
  },
  parseMarkdown: (token, h) => {
    const blocks = h.parseChildren(token.tokens ?? [])
    return h.createNode("footnoteDefinition", { label: token.label }, blocks.length ? blocks : [h.createNode("paragraph")])
  },
  renderMarkdown: (node, h) => {
    const content = h.renderChildren(node.content ?? [], "\n\n").replace(/\n(?=[^\n])/g, "\n    ")
    return `[^${node.attrs?.label}]: ${content}`
  }
})
