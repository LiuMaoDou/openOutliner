import { Bold, Code2, Highlighter, IndentDecrease, IndentIncrease, Italic, Palette, Strikethrough } from "lucide-react"
import { useRef, useState, type RefObject } from "react"
import { createPortal } from "react-dom"
import { useMobileEditorViewport } from "./useMobileEditorViewport"
import { MARKDOWN_TEXT_COLORS, type MarkdownStyle, type MarkdownTextColor } from "./markdownEditing"

const styles = [
  ["bold", "Bold", Bold],
  ["italic", "Italic", Italic],
  ["strike", "Strike", Strikethrough],
  ["code", "Inline code", Code2],
  ["highlight", "Highlight", Highlighter]
] as const

type Formatting = {
  onStyle: (style: MarkdownStyle) => void
  onColor: (color: MarkdownTextColor | null) => void
}

export function MarkdownControls({ open, toggle, onStyle, onColor }: Formatting & {
  open: boolean
  toggle: () => void
}) {
  return <>
    <div className="markdownFormatButtons">
      {styles.map(([style, label, Icon]) => (
        <button key={style} type="button" aria-label={label}
          className={style === "highlight" ? "markdownHighlightButton" : undefined}
          onClick={() => onStyle(style)}>
          <Icon size={16} />
          <span>{style === "code" ? "Code" : label}</span>
        </button>
      ))}
      <button className="markdownColorButton" type="button" aria-label="Text color"
        aria-expanded={open} onClick={toggle}>
        <Palette size={16} />
        <span>Text color</span>
      </button>
    </div>
    {open && (
      <div className="markdownColorPalette" role="group" aria-label="Text colors">
        <button className="markdownColorSwatch markdownColorSwatch-default" type="button"
          aria-label="Default color" onClick={() => onColor(null)}>
          <i>A</i>
          <span>Default</span>
        </button>
        {MARKDOWN_TEXT_COLORS.map(color => (
          <button className={`markdownColorSwatch markdownColorSwatch-${color.id}`}
            type="button" aria-label={`${color.label} text`} key={color.id} onClick={() => onColor(color.id)}>
            <i />
            <span>{color.label}</span>
          </button>
        ))}
      </div>
    )}
  </>
}

export function MobileEditToolbar({ inputRef, canIndent, canOutdent, onIndent, onOutdent, onStyle, onColor }: Formatting & {
  inputRef: RefObject<HTMLTextAreaElement | null>
  canIndent: boolean
  canOutdent: boolean
  onIndent: () => void
  onOutdent: () => void
}) {
  // The installed Android shell already has native indent and outdent buttons.
  const nativeHierarchy = "openOutlinerAndroidCommand" in window
  const barRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [composing, setComposing] = useState(false)

  useMobileEditorViewport(inputRef, barRef, setOpen, setComposing)

  return createPortal(
    <div className="mobileEditToolbar" role="toolbar" aria-label="大纲编辑" ref={barRef}
      onPointerDown={event => { event.preventDefault(); event.stopPropagation() }}
      onMouseDown={event => event.preventDefault()}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation() }}
      onClick={event => event.stopPropagation()}>
      <fieldset disabled={composing} data-native-hierarchy={nativeHierarchy}>
        <MarkdownControls open={open} toggle={() => setOpen(!open)}
          onStyle={style => { setOpen(false); onStyle(style) }}
          onColor={color => { setOpen(false); onColor(color) }} />
        {!nativeHierarchy && <div className="mobileHierarchy">
          <button type="button" disabled={!canOutdent} onClick={() => { setOpen(false); onOutdent() }}>
            <IndentDecrease size={20} />提升
          </button>
          <button type="button" disabled={!canIndent} onClick={() => { setOpen(false); onIndent() }}>
            <IndentIncrease size={20} />缩进
          </button>
        </div>}
      </fieldset>
    </div>, document.body
  )
}
