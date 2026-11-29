import { Editor, type EditorOptions } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import Highlight from "@tiptap/extension-highlight"
import Image from "@tiptap/extension-image"
import Paragraph from "@tiptap/extension-paragraph"
import { TaskItem, TaskList } from "@tiptap/extension-list"
import { TableKit } from "@tiptap/extension-table"
import { Markdown } from "@tiptap/markdown"
import { Marked, type marked } from "marked"
import { FootnoteDefinition, FootnoteReference } from "./knowledgeFootnotes"
import { knowledgeImageUrl, readKnowledgeImages, writeKnowledgeAnswer } from "./knowledgeImages"

const KnowledgeParagraph = Paragraph.extend({
  parseMarkdown(token, helpers) {
    // Our images are inline, including when an image occupies a whole paragraph.
    if (token.tokens?.length === 1 && token.tokens[0].type === "image") {
      return helpers.createNode("paragraph", {}, helpers.parseInline(token.tokens))
    }
    return this.parent!(token, helpers)
  }
})

export function createKnowledgeRichText(element: HTMLElement, content: string, onChange: (markdown: string) => void,
  options: Pick<EditorOptions, "onTransaction" | "editorProps">) {
  const images = readKnowledgeImages(content)
  const references = new Map(Array.from(images, ([id, url]) => [url, id]))
  const image = Image.extend({
    renderHTML({ HTMLAttributes }) {
      return ["img", { ...HTMLAttributes, src: knowledgeImageUrl(HTMLAttributes.src) || undefined }]
    },
    renderMarkdown(node, helpers, context) {
      const id = references.get(node.attrs?.src)
      if (!id) return this.parent!(node, helpers, context)
      const alt = String(node.attrs?.alt ?? "").replace(/[\\[\]]/g, "\\$&")
      return `![${alt}][${id}]`
    }
  }).configure({ inline: true, allowBase64: true })

  const editor = new Editor({
    ...options, element, content, contentType: "markdown",
    extensions: [
      StarterKit.configure({ link: { openOnClick: false }, paragraph: false, underline: false, trailingNode: false }),
      KnowledgeParagraph, FootnoteDefinition, FootnoteReference, Highlight, image, TableKit, TaskList, TaskItem.configure({ nested: true }),
      // Each editor registers tokenizers. Keep these off the shared marked singleton.
      Markdown.configure({ marked: new Marked() as unknown as typeof marked, markedOptions: { gfm: true } })
    ],
    onUpdate: ({ editor }) => {
      const markdown = editor.isEmpty ? "" : editor.getMarkdown()
      onChange(markdown.trim() ? writeKnowledgeAnswer(markdown, images) : "")
    }
  })

  function insertImages(files: { name: string; url: string }[]) {
    const nodes = files.map(({ name, url }) => {
      if (!references.has(url)) {
        const id = "knowledge-image-" + crypto.randomUUID()
        references.set(url, id)
        images.set(id, url)
      }
      return { type: "image", attrs: { src: url, alt: name || "图片" } }
    })
    editor.chain().focus().insertContent(nodes).run()
  }

  return { editor, insertImages }
}
