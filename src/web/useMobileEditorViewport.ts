import { useLayoutEffect, type RefObject } from "react"
import { resizeTitleInput } from "./outlineInteraction"

// The title mirror wraps exactly like the textarea. Show the whole selection
// when possible, otherwise follow the handle the user is moving.
function selectedLines(input: HTMLTextAreaElement, bounds: DOMRect, available: number) {
  const text = input.parentElement?.querySelector(".nodeTitleMeasure")?.firstChild
  if (!(text instanceof Text) || text.data !== input.value) return
  const range = document.createRange()
  const { selectionStart, selectionEnd, selectionDirection } = input
  range.setStart(text, selectionStart)
  range.setEnd(text, selectionEnd)
  if (!range.collapsed) {
    const selection = range.getBoundingClientRect()
    if (selection.height && selection.height <= available) return selection
    range.collapse(selectionDirection === "backward")
  }
  // A collapsed range after the final newline may have no box.
  if (range.startOffset === text.length) {
    return { top: bounds.bottom - parseFloat(getComputedStyle(input).lineHeight), bottom: bounds.bottom }
  }
  const caret = range.getBoundingClientRect()
  if (caret.height) return caret
  range.setEnd(text, range.startOffset + 1)
  return range.getBoundingClientRect()
}

// The layout viewport often stays full-height when the keyboard opens.
// Keep the toolbar anchored to the visible bottom and let the final row scroll above it.
export function useMobileEditorViewport(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  barRef: RefObject<HTMLDivElement | null>,
  setOpen: (open: boolean) => void,
  setComposing: (composing: boolean) => void
) {
  useLayoutEffect(() => {
    const input = inputRef.current
    const bar = barRef.current
    const list = input?.closest<HTMLElement>(".outlineList")
    const surface = list?.closest<HTMLElement>(".contentGrid")
    if (!input || !bar || !list || !surface) return
    const viewport = window.visualViewport
    let frame = 0
    const adjust = () => {
      if (document.activeElement !== input) return
      const top = viewport?.offsetTop ?? 0
      const bottom = top + (viewport?.height ?? window.innerHeight)
      const inset = Math.max(0, window.innerHeight - bottom)
      bar.classList.toggle("keyboardRaised", inset > 0)
      bar.style.bottom = `${inset}px`
      bar.style.left = `${viewport?.offsetLeft ?? 0}px`
      bar.style.width = `${viewport?.width ?? window.innerWidth}px`
      const barTop = bar.getBoundingClientRect().top
      list.style.setProperty("--edit-inset", `${window.innerHeight - barTop + 12}px`)
      const upper = Math.max(top, surface.getBoundingClientRect().top) + 8
      const lower = barTop - 12
      const rect = input.getBoundingClientRect()
      if (lower <= upper || (rect.top >= upper && rect.bottom <= lower)) return
      const target = rect.height <= lower - upper ? rect : selectedLines(input, rect, lower - upper)
      if (!target) return
      if (target.bottom > lower) surface.scrollTop += target.bottom - lower
      else if (target.top < upper) surface.scrollTop += target.top - upper
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(adjust)
    }
    const close = () => setOpen(false)
    const start = () => {
      close()
      setComposing(true)
    }
    const end = () => setComposing(false)
    const observer = new ResizeObserver(entries => {
      if (entries.some(entry => entry.target === input)) resizeTitleInput(input)
      schedule()
    })
    observer.observe(bar)
    observer.observe(input)
    const controller = new AbortController()
    const options = { signal: controller.signal }
    viewport?.addEventListener("resize", schedule, options)
    viewport?.addEventListener("scroll", schedule, options)
    window.addEventListener("resize", schedule, options)
    // Moving a selection handle changes neither the input size nor the text.
    document.addEventListener("selectionchange", schedule, options)
    input.addEventListener("select", schedule, options)
    input.addEventListener("input", () => {
      close()
      schedule()
    }, options)
    input.addEventListener("pointerdown", close, options)
    input.addEventListener("compositionstart", start, options)
    input.addEventListener("compositionend", end, options)
    adjust()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      controller.abort()
      // Removing the inset between sibling editors clamps scrollTop to the
      // pre-keyboard limit and makes the outline jump back on every Enter.
      requestAnimationFrame(() => {
        if (!list.querySelector(".nodeTitle:focus") || !document.querySelector(".mobileEditToolbar")) {
          list.style.removeProperty("--edit-inset")
        }
      })
    }
  }, [inputRef, barRef, setOpen, setComposing])
}
