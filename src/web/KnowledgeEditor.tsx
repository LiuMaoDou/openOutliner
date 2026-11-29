import { useEffect, useMemo, useRef, useState } from "react"
import { BookOpen, Bold, Check, Code2, Columns2, Eye, Heading2, Highlighter, ImagePlus, Link2, List, PencilLine, X } from "lucide-react"
import { prepareImage, readKnowledgeAnswer, writeKnowledgeAnswer } from "./knowledgeImages"
import { KnowledgePreview } from "./KnowledgePreview"
import { registerUpdateBarrier } from "./appUpdates"
import "./knowledge.css"

export interface KnowledgeDraft {
  title: string
  answer: string | null
}

const views = [
  { id: "edit", label: "编辑", Icon: PencilLine },
  { id: "preview", label: "预览", Icon: Eye },
  { id: "split", label: "分屏", Icon: Columns2 }
] as const

const formats = [
  { label: "标题", Icon: Heading2, before: "## ", after: "", placeholder: "小标题", block: true },
  { label: "粗体", Icon: Bold, before: "**", after: "**", placeholder: "重点内容" },
  { label: "高亮", Icon: Highlighter, before: "==", after: "==", placeholder: "高亮内容" },
  { label: "列表", Icon: List, before: "- ", after: "", placeholder: "列表内容", block: true },
  { label: "代码块", Icon: Code2, before: "```\n", after: "\n```", placeholder: "代码", block: true },
  { label: "链接", Icon: Link2, before: "[", after: "](https://example.com)", placeholder: "链接文字" }
]

export function KnowledgeEditor({ initial, onSave, onClose }: {
  initial: KnowledgeDraft
  onSave: (title: string, answer: string) => Promise<void>
  onClose: () => void
}) {
  const [original] = useState(() => readKnowledgeAnswer(initial.answer ?? ""))
  const [title, setTitle] = useState(initial.title)
  const [answer, setAnswer] = useState(original.text)
  const [images, setImages] = useState(original.images)
  const [view, setView] = useState<"edit" | "preview" | "split">("edit")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const dialog = useRef<HTMLDialogElement>(null)
  const question = useRef<HTMLTextAreaElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const dirty = title !== initial.title || answer !== original.text
  const markdown = useMemo(() => writeKnowledgeAnswer(answer, images), [answer, images])

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    if (initial.title) input.current?.focus()
    else question.current?.focus()
    return () => element.close()
  }, [initial.title])

  useEffect(() => {
    if (!dirty && !busy) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    const unregister = registerUpdateBarrier(async () => { throw new Error("请先保存知识编辑器中的修改。") })
    return () => {
      window.removeEventListener("beforeunload", warn)
      unregister()
    }
  }, [dirty, busy])

  function close() {
    if (!busy && (!dirty || window.confirm("放弃未保存的修改？"))) onClose()
  }

  async function save() {
    if (busy) return
    if (!title.trim() || !answer.trim()) {
      setError(!title.trim() ? "请填写问题。" : "请填写答案。")
      if (!title.trim()) question.current?.focus()
      else {
        setView("edit")
        requestAnimationFrame(() => input.current?.focus())
      }
      return
    }
    setError("")
    setBusy(true)
    try {
      await onSave(title, markdown)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败，请重试。")
      setBusy(false)
    }
  }

  function insert(before: string, after: string, placeholder: string, block = false) {
    const area = input.current
    if (!area) return
    const { selectionStart: start, selectionEnd: end } = area
    const selected = answer.slice(start, end) || placeholder
    const prefix = block && start && answer[start - 1] !== "\n" ? "\n\n" : ""
    const suffix = block && end < answer.length && answer[end] !== "\n" ? "\n\n" : ""
    setAnswer(answer.slice(0, start) + prefix + before + selected + after + suffix + answer.slice(end))
    requestAnimationFrame(() => {
      area.focus()
      const cursor = start + prefix.length + before.length
      area.setSelectionRange(cursor, cursor + selected.length)
    })
  }

  async function insertImages(files: File[]) {
    const area = input.current
    if (!area || !files.length || busy) return
    const { selectionStart: start, selectionEnd: end } = area
    setBusy(true)
    setError("")
    try {
      const attached = new Map(images)
      const links: string[] = []
      for (const file of files) {
        const id = "knowledge-image-" + crypto.randomUUID()
        attached.set(id, await prepareImage(file))
        const alt = file.name.replace(/[\[\]\\\r\n]/g, "") || "图片"
        links.push(`![${alt}][${id}]`)
      }
      const inserted = (start ? "\n\n" : "") + links.join("\n\n") + "\n\n"
      setImages(attached)
      setAnswer(answer.slice(0, start) + inserted + answer.slice(end))
      setView("split")
      requestAnimationFrame(() => {
        area.focus()
        area.setSelectionRange(start + inserted.length, start + inserted.length)
      })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "图片读取失败。")
    } finally {
      setBusy(false)
    }
  }

  return <dialog className="knowledgeEditor" ref={dialog} aria-labelledby="knowledge-heading"
    onCancel={event => { event.preventDefault(); close() }}
    onKeyDown={event => {
      event.stopPropagation()
      if (!event.nativeEvent.isComposing && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault()
        void save()
      }
    }}>
    <header className="knowledgeHeader">
      <span className="knowledgeHeaderIcon" aria-hidden="true"><BookOpen size={17} /></span>
      <h2 id="knowledge-heading">{initial.answer === null ? "添加知识" : "编辑知识"}</h2>
      <button type="button" className="iconButton" aria-label="关闭" onClick={close} disabled={busy}><X size={18} /></button>
    </header>
    <div className="knowledgeForm">
      <label htmlFor="knowledge-question">问题 <b>*</b></label>
      <textarea id="knowledge-question" rows={1} ref={question} value={title} disabled={busy}
        required onChange={event => setTitle(event.target.value)} />
      <div className="knowledgeAnswerHeading">
        <label htmlFor="knowledge-answer">答案 <b>*</b></label>
        <div className="viewSwitch" role="group" aria-label="编辑视图">
          {views.map(({ id, label, Icon }) => <button type="button" key={id}
            aria-pressed={view === id} disabled={busy} onClick={() => setView(id)}>
            <Icon size={15} />{label}
          </button>)}
        </div>
      </div>
      <div className="knowledgeBox">
        {view !== "preview" && <div className="knowledgeToolbar" role="toolbar" aria-label="Markdown 格式工具">
          {formats.map(({ label, Icon, before, after, placeholder, block }) => <button type="button" key={label} className="iconButton"
            aria-label={label} title={label} disabled={busy} onMouseDown={event => event.preventDefault()}
            onClick={() => insert(before, after, placeholder, block)}><Icon size={18} /></button>)}
          <button type="button" className="iconButton" aria-label="插入本地图片" title="插入本地图片" disabled={busy}
            onMouseDown={event => event.preventDefault()} onClick={() => filePicker.current?.click()}><ImagePlus size={18} /></button>
          <input type="file" ref={filePicker} accept="image/png,image/jpeg,image/webp,image/gif" hidden multiple
            onChange={event => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ""
              void insertImages(files)
            }} />
        </div>}
        <div className={`knowledgePanes ${view}`}>
          {view !== "preview" && <textarea id="knowledge-answer" ref={input} value={answer}
            readOnly={busy} required spellCheck={false} placeholder="写下答案…" aria-label="答案 Markdown 内容"
            onChange={event => setAnswer(event.target.value)}
            onPaste={event => {
              const files = Array.from(event.clipboardData.files)
              if (files.length) { event.preventDefault(); void insertImages(files) }
            }} />}
          {view !== "edit" && <div className="knowledgePreviewPane" role="region" aria-label="答案预览">
            <KnowledgePreview content={markdown} />
          </div>}
        </div>
        <div className="knowledgeStatus"><span>Markdown</span><span>{answer.length.toLocaleString()} 字符</span></div>
      </div>
      {error && <p className="knowledgeError" role="alert">{error}</p>}
    </div>
    <footer className="knowledgeFooter dialogActions">
      <kbd>⌘ / Ctrl + Enter</kbd>
      <button type="button" disabled={busy} onClick={close}>取消</button>
      <button type="button" className="primary" disabled={busy} onClick={() => void save()}><Check size={16} />保存</button>
    </footer>
  </dialog>
}
