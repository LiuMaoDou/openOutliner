import { useVirtualizer } from "@tanstack/react-virtual"
import { memo, useCallback, useImperativeHandle, useLayoutEffect, type ReactNode, type Ref, type RefObject } from "react"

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

export interface OutlineListHandle {
  centerItem: (index: number) => void
}

export function VirtualOutlineList({ ref, listRef, count, getScrollElement, scrollMargin, gap,
  getItemKey, estimateSize, selectedIndex, children }: {
  ref: Ref<OutlineListHandle>
  listRef: RefObject<HTMLDivElement | null>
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
    overscan: 16,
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

  return (
    <div className="virtualOutlineList" ref={attachList}>
      {virtualizer.getVirtualItems().map(item => (
        <OutlineItem key={item.key} index={item.index} measure={virtualizer.measureElement} render={children} />
      ))}
    </div>
  )
}
