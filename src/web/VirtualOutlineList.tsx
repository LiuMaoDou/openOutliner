import { flushSync } from "react-dom"
import { noteOutlineScroll } from "./scrollIdle"
import { defaultRangeExtractor, observeElementOffset, useVirtualizer, type Range } from "@tanstack/react-virtual"
import { memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, type ReactNode, type Ref, type RefObject } from "react"

type RenderItem = (index: number) => ReactNode

// Positions are owned by the virtualizer. Keep both the wrapper and its
// editor out of React's scroll updates while the same item stays in view.
const OutlineItem = memo(function OutlineItem({ index, render, measure }: {
  index: number
  render: RenderItem
  measure: (node: HTMLDivElement | null) => void
}) {
  return (
    <div className="virtualOutlineRow" data-index={index} ref={measure}>
      {render(index)}
    </div>
  )
})

// Snap both edges to the same small block. Ordinary motion within the
// block does not allocate row elements or invalidate layout.
const block = 4
const buffer = 16
const blockFirst = (index: number) => index - index % block
const blockLast = (index: number) => blockFirst(index) + block - 1
export function mobileRange({ startIndex, endIndex, count, overscan }: Range) {
  return defaultRangeExtractor({
    startIndex: blockFirst(startIndex),
    endIndex: blockLast(endIndex),
    count, overscan
  })
}

interface WindowBounds {
  first: number
  last: number
}

// Keep a buffer of at least 16 rows once settled. An extra four rows
// on the trailing edge absorb short reversals without remounting editors.
// A jump always gets the whole viewport plus a guard in the first commit.
// Only the optional buffer is spread out over subsequent frames.
export function planMobileWindow(target: WindowBounds, visible: WindowBounds, previous?: WindowBounds) {
  const overlap = previous && previous.last >= target.first && previous.first <= target.last
  const keepFirst = overlap ? previous.first : visible.first
  const keepLast = overlap ? previous.last : visible.last
  const goalFirst = Math.max(target.first, Math.min(keepFirst, blockFirst(visible.first) - buffer))
  const goalLast = Math.min(target.last, Math.max(keepLast, blockLast(visible.last) + buffer))
  const first = Math.max(goalFirst, Math.min(blockFirst(visible.first) - block, keepFirst - block))
  const last = Math.min(goalLast, Math.max(blockLast(visible.last) + block, keepLast + block))
  return { first, last, pending: first > goalFirst || last < goalLast }
}

export interface OutlineListHandle {
  centerItem: (index: number) => void
}

export function VirtualOutlineList({ ref, listRef, compact, count, getScrollElement, scrollMargin, gap,
  getItemKey, estimateSize, selectedIndex, children }: {
  ref: Ref<OutlineListHandle>
  listRef: RefObject<HTMLDivElement | null>
  compact: boolean
  count: number
  getScrollElement: () => HTMLElement | null
  scrollMargin: number
  gap: number
  getItemKey: (index: number) => string | number
  estimateSize: (index: number) => number
  selectedIndex: number
  children: RenderItem
}) {
  const previous = useRef<WindowBounds | undefined>(undefined)
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count, getScrollElement, scrollMargin, gap, getItemKey, estimateSize,
    // Let React schedule ordinary movement. Only a fling that would
    // expose an unmounted edge needs a commit before the next paint.
    // Read cached geometry, never trigger layout from the scroll handler.
    observeElementOffset: compact ? (instance, notify) => observeElementOffset(instance, (offset, scrolling) => {
      if (scrolling) noteOutlineScroll()
      const mounted = previous.current
      const height = instance.scrollRect?.height
      if (scrolling && mounted && height) {
        const sizes = instance.measurementsCache
        const above = mounted.first > 0 && sizes[mounted.first]?.start > offset
        const below = mounted.last < instance.options.count - 1 && sizes[mounted.last]?.end < offset + height
        if (above || below) {
          flushSync(() => notify(offset, scrolling))
          return
        }
      }
      notify(offset, scrolling)
    }) : observeElementOffset,
    // Keep measured heights on re-entry. ResizeObserver corrects wrapping
    // after a width or content change without a synchronous layout read.
    measureElement: (element, entry, instance) => {
      const height = entry?.borderBoxSize?.[0]?.blockSize
      if (height !== undefined) return Math.ceil(height)
      const key = getItemKey(instance.indexFromElement(element))
      return instance.itemSizeCache.get(key) ?? Math.ceil(element.getBoundingClientRect().height)
    },
    // Keep roughly one phone viewport ready in either direction, even
    // when the next frame is delayed by a sync or a long formatted row.
    overscan: compact ? buffer + block : 16,
    rangeExtractor: compact ? mobileRange : defaultRangeExtractor,
    directDomUpdates: true,
    directDomUpdatesMode: "position",
    useFlushSync: false
  })
  const attachList = useCallback((element: HTMLDivElement | null) => {
    listRef.current = element
    virtualizer.containerRef(element)
  }, [listRef, virtualizer])

  useImperativeHandle(ref, () => ({
    centerItem: index => virtualizer.scrollToIndex(index, { align: "center" })
  }), [virtualizer])

  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) =>
      instance.scrollDirection !== "backward" && item.index !== selectedIndex &&
      Math.abs(delta) >= 1 && item.end <= (instance.scrollOffset ?? 0)
    return () => { virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined }
  }, [virtualizer, selectedIndex])

  // Row offsets are applied directly. A resize that leaves the mounted
  // indexes intact needs no new React elements, even for wrapped titles.
  const indexes = virtualizer.getVirtualIndexes()
  const target = { first: indexes[0] ?? 0, last: indexes.at(-1) ?? -1 }
  const [, refill] = useReducer(n => n + 1, 0)
  const range = virtualizer.range
  const { first, last, pending } = compact && range
    ? planMobileWindow(target, { first: range.startIndex, last: range.endIndex }, previous.current)
    : { ...target, pending: false }
  useLayoutEffect(() => {
    previous.current = last < first ? undefined : { first, last }
    if (!pending) return
    // Never queue a stale range. A reversal, resize or tree mutation will
    // recompute against the latest virtualizer before the next commit.
    const frame = requestAnimationFrame(() => refill())
    return () => cancelAnimationFrame(frame)
  }, [first, last, pending])
  const length = last - first + 1
  const items = useMemo(() => Array.from({ length }, (_, i) => {
    const index = first + i
    return <OutlineItem key={getItemKey(index)} index={index} measure={virtualizer.measureElement} render={children} />
  }), [first, length, getItemKey, virtualizer, children])

  return <div className="virtualOutlineList" ref={attachList}>{items}</div>
}
