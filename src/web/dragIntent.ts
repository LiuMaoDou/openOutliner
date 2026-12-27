import type { PointerEvent as ReactPointerEvent } from "react"

const holdMs = 400
const touchSlop = 8

/** Leave ordinary swipes to the browser. Only a stationary hold claims a touch drag. */
export function onDragIntent(
  event: ReactPointerEvent<HTMLButtonElement>,
  start: (pointer: PointerEvent, handle: HTMLButtonElement) => void,
  onTap?: () => void
) {
  const handle = event.currentTarget
  const pointer = event.nativeEvent
  if (pointer.button !== 0 || !pointer.isPrimary) return
  if (pointer.pointerType !== "touch") {
    start(pointer, handle)
    return
  }

  const listeners = new AbortController()
  const { signal } = listeners
  let dragging = false
  const timer = window.setTimeout(() => {
    if (!handle.isConnected) return cancel()
    dragging = true
    start(pointer, handle)
  }, holdMs)
  function cancel() {
    window.clearTimeout(timer)
    listeners.abort()
  }

  window.addEventListener("pointerdown", next => {
    if (!dragging && next.pointerId !== pointer.pointerId) cancel()
  }, { signal })
  window.addEventListener("pointermove", move => {
    if (move.pointerId !== pointer.pointerId || dragging) return
    if (Math.hypot(move.clientX - pointer.clientX, move.clientY - pointer.clientY) >= touchSlop) cancel()
  }, { signal })
  window.addEventListener("pointerup", up => {
    if (up.pointerId !== pointer.pointerId) return
    cancel()
    if (!dragging) onTap?.()
  }, { signal })
  window.addEventListener("pointercancel", e => {
    if (e.pointerId === pointer.pointerId) cancel()
  }, { signal })
  window.addEventListener("blur", cancel, { signal })
  // Changing touch-action after pointerdown is too late for the current gesture.
  handle.addEventListener("touchmove", move => {
    if (dragging && move.cancelable) move.preventDefault()
  }, { passive: false, signal })
  handle.addEventListener("contextmenu", menu => {
    menu.preventDefault()
    menu.stopPropagation()
  }, { signal })
}
