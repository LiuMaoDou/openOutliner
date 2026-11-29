import { useCallback, useEffect, useRef, useState } from "react"
import { Bold, Code2, Heading2, Highlighter, ImagePlus, Link2, List, X } from "lucide-react"
import type { Editor } from "@tiptap/core"
import { formatOutlineTitle, splitOutlineTitle } from "../backend/shared/outlineTitle"
import { registerUpdateBarrier } from "./appUpdates"
import { beginNodeEdit, endNodeEdit, flushNodeDraft, readNodeDraft, stageNodeDraft } from "./offline"
import { prepareImage } from "./knowledgeImages"
import { createKnowledgeRichText } from "./knowledgeRichText"
import "./knowledge.css"

function editLink(editor: Editor) {
  const previous: string = editor.getAttributes("link").href ?? ""
  const value = window.prompt("链接地址", previous || "https://")?.trim()
  if (value === undefined) return
  const chain = editor.chain().focus().extendMarkRange("link")
  if (!value) { chain.unsetLink().run(); return }
  const href = /^[a-z][a-z0-9+.-]*:|^[#\/]/i.test(value) ? value : `https://${value}`
  if (editor.state.selection.empty && !previous) {
    chain.insertContent({ type: "text", text: value, marks: [{ type: "link", attrs: { href } }] }).run()
  } else chain.setLink({ href }).run()
}

const formats = [
  { name: "heading", label: "小标题", Icon: Heading2, apply: (e: Editor) => e.chain().focus().toggleHeading({ level: 2 }).run() },
  { name: "bold", label: "粗体", Icon: Bold, apply: (e: Editor) => e.chain().focus().toggleBold().run() },
  { name: "highlight", label: "高亮", Icon: Highlighter, apply: (e: Editor) => e.chain().focus().toggleHighlight().run() },
  { name: "bulletList", label: "列表", Icon: List, apply: (e: Editor) => e.chain().focus().toggleBulletList().run() },
  { name: "codeBlock", label: "代码块", Icon: Code2, apply: (e: Editor) => e.chain().focus().toggleCodeBlock().run() },
  { name: "link", label: "链接", Icon: Link2, apply: editLink }
]

export function KnowledgeEditor({ nodeId, storedTitle, knowledge, onClose }: {
  nodeId: string
  storedTitle: string
  knowledge: string | null
  onClose: () => void
}) {
  const [initial] = useState(() => ({
    title: splitOutlineTitle(readNodeDraft(nodeId, "title") ?? storedTitle),
    content: readNodeDraft(nodeId, "knowledge") ?? knowledge ?? ""
  }))
  const [title, setTitle] = useState(initial.title.text)
  const [status, setStatus] = useState("")
  const [imageError, setImageError] = useState("")
  const [saveError, setSaveError] = useState("")
  const [busy, setBusy] = useState(false)
  const [activeFormats, setActiveFormats] = useState("")
  const dialog = useRef<HTMLDialogElement>(null)
  const titleInput = useRef<HTMLTextAreaElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const rich = useRef<ReturnType<typeof createKnowledgeRichText> | null>(null)
  const picker = useRef<HTMLInputElement>(null)
  const uploading = useRef<Promise<void> | null>(null)
  const closing = useRef(false)

  const stage = useCallback((field: "title" | "knowledge", value: string) => {
    setStatus("正在保存…")
    stageNodeDraft(nodeId, field, value, field === "title" ? storedTitle : knowledge ?? "")
  }, [nodeId, storedTitle, knowledge])

  const attach = useCallback((files: File[]) => {
    const session = rich.current
    if (!session || !files.length || uploading.current || closing.current) return
    session.editor.setEditable(false, false)
    setBusy(true)
    setImageError("")
    uploading.current = Promise.all(files.map(async file => ({ name: file.name, url: await prepareImage(file) })))
      .then(images => { if (!session.editor.isDestroyed) session.insertImages(images) })
      .catch(reason => setImageError(reason instanceof Error ? reason.message : "图片读取失败。"))
      .finally(() => {
        uploading.current = null
        if (!closing.current && !session.editor.isDestroyed) {
          session.editor.setEditable(true, false)
          setBusy(false)
        }
      })
  }, [])

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    beginNodeEdit(nodeId, "title", storedTitle)
    beginNodeEdit(nodeId, "knowledge", knowledge ?? "")
    const session = createKnowledgeRichText(host.current!, initial.content, content => stage("knowledge", content), {
      editorProps: {
        attributes: { class: "knowledgeMarkdown knowledgeWriting", role: "textbox", "aria-labelledby": "knowledge-content-label", "aria-multiline": "true" },
        handlePaste: (_view, event) => {
          const clipboard = event.clipboardData
          if (!clipboard) return false
          const files = Array.from(clipboard.files)
          if (files.length) { attach(files); return true }
          const markdown = clipboard.getData("text/markdown")
          if (markdown) return session.editor.commands.insertContent(markdown, { contentType: "markdown" })
          return false
        }
      },
      onTransaction: ({ editor }) => {
        setActiveFormats(formats.filter(f => editor.isActive(f.name)).map(f => f.name).join(" "))
      }
    })
    rich.current = session
    if (initial.title.text) session.editor.view.focus()
    else titleInput.current?.focus()

    const saved = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail.nodeId === nodeId && readNodeDraft(nodeId, "title") === undefined && readNodeDraft(nodeId, "knowledge") === undefined) {
        setStatus("已自动保存")
        setSaveError("")
      }
    }
    const failed = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail.nodeId !== nodeId || detail.field === "body") return
      setStatus("")
      setSaveError(detail.error instanceof Error ? detail.error.message : "自动保存失败，草稿已保留。")
    }
    const flush = async () => {
      await uploading.current
      await Promise.all([flushNodeDraft(nodeId, "title"), flushNodeDraft(nodeId, "knowledge")])
    }
    const unregister = registerUpdateBarrier(flush)
    const warn = (event: BeforeUnloadEvent) => { if (uploading.current) event.preventDefault() }
    window.addEventListener("outliner-draft-saved", saved)
    window.addEventListener("outliner-draft-error", failed)
    window.addEventListener("beforeunload", warn)
    return () => {
      unregister()
      window.removeEventListener("beforeunload", warn)
      window.removeEventListener("outliner-draft-saved", saved)
      window.removeEventListener("outliner-draft-error", failed)
      session.editor.destroy()
      rich.current = null
      element.close()
      for (const field of ["title", "knowledge"] as const) void endNodeEdit(nodeId, field).catch(() => {})
    }
  }, [attach, initial, knowledge, nodeId, stage, storedTitle])

  async function close() {
    if (closing.current) return
    closing.current = true
    setBusy(true)
    rich.current?.editor.setEditable(false, false)
    try {
      await uploading.current
      await Promise.all([flushNodeDraft(nodeId, "title"), flushNodeDraft(nodeId, "knowledge")])
      onClose()
    } catch (reason) {
      closing.current = false
      rich.current?.editor.setEditable(true, false)
      setBusy(false)
      setSaveError(reason instanceof Error ? reason.message : "自动保存失败，草稿已保留。")
    }
  }

  return <dialog className="knowledgeEditor" ref={dialog} aria-label="知识编辑器"
    onCancel={event => { event.preventDefault(); void close() }}
    onKeyDownCapture={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        void close()
      }
    }}
    onKeyDown={event => event.stopPropagation()}>
    <div className="knowledgeForm">
      <div className="knowledgeLabelRow">
        <label htmlFor="knowledge-title">标题</label>
        <small role="status">{status}</small>
        <button type="button" className="iconButton" aria-label="关闭" title="关闭" onClick={() => void close()}><X size={17} /></button>
      </div>
      <textarea id="knowledge-title" rows={1} ref={titleInput} value={title} disabled={busy}
        onChange={event => {
          setTitle(event.target.value)
          stage("title", formatOutlineTitle(event.target.value, initial.title.hasDivider))
        }} />
      <label id="knowledge-content-label" onClick={() => rich.current?.editor.commands.focus()}>内容</label>
      <div className="knowledgeBox">
        <div className="knowledgeToolbar" role="toolbar" aria-label="内容格式">
          {formats.map(({ name, label, Icon, apply }) => <button type="button" key={name} className="iconButton"
            aria-label={label} title={label} aria-pressed={activeFormats.split(" ").includes(name)} disabled={busy}
            onMouseDown={event => event.preventDefault()} onClick={() => { if (rich.current) apply(rich.current.editor) }}><Icon size={17} /></button>)}
          <button type="button" className="iconButton" aria-label="插入本地图片" title="插入本地图片" disabled={busy}
            onMouseDown={event => event.preventDefault()} onClick={() => picker.current?.click()}><ImagePlus size={17} /></button>
          <input type="file" ref={picker} accept="image/png,image/jpeg,image/webp,image/gif" hidden multiple
            onChange={event => { attach(Array.from(event.target.files ?? [])); event.target.value = "" }} />
        </div>
        <div className="knowledgeBody" ref={host} />
      </div>
      {imageError && <p role="alert" className="knowledgeError">{imageError}</p>}
      {saveError && <p role="alert" className="knowledgeError">{saveError}{" "}
        <button type="button" onClick={onClose}>保留草稿并关闭</button></p>}
    </div>
  </dialog>
}
