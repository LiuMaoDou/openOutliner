import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual"
import { memo, useCallback, useImperativeHandle, useLayoutEffect, useMemo, type ReactNode, type Ref, type RefObject } from "react"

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

// Align the mobile window to pairs of rows. The native scroller can move
// within a window without React mounting and removing one row at a time.
export function mobileRange({ startIndex, endIndex, count, overscan }: Range) {
  return defaultRangeExtractor({
    startIndex: startIndex - startIndex % 2,
    endIndex: endIndex + 1 - endIndex % 2,
    count, overscan
  })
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
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count, getScrollElement, scrollMargin, gap, getItemKey, estimateSize,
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
    overscan: compact ? 20 : 16,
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
  const first = indexes[0] ?? 0
  const length = indexes.length
  const items = useMemo(() => Array.from({ length }, (_, i) => {
    const index = first + i
    return <OutlineItem key={getItemKey(index)} index={index} measure={virtualizer.measureElement} render={children} />
  }), [first, length, getItemKey, virtualizer, children])

  return <div className="virtualOutlineList" ref={attachList}>{items}</div>
}
