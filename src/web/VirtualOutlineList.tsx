import { useVirtualizer } from "@tanstack/react-virtual"
import { memo, useImperativeHandle, useLayoutEffect, type ReactNode, type Ref } from "react"

type RenderItem = (index: number) => ReactNode

// During a scroll only the wrapper position changes. A parent update supplies
// a fresh render function so edits, selection and event handlers stay current.
const ItemContent = memo(function ItemContent({ index, render }: { index: number; render: RenderItem }) {
  return render(index)
})

export interface OutlineListHandle {
  centerItem: (index: number) => void
}

export function VirtualOutlineList({ ref, listRef, count, getScrollElement, scrollMargin, gap,
  getItemKey, estimateSize, selectedIndex, children }: {
  ref: Ref<OutlineListHandle>
  listRef: Ref<HTMLDivElement>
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
    measureElement: (element, entry) =>
      Math.ceil(entry?.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height),
    overscan: 16,
    useFlushSync: false,
    useAnimationFrameWithResizeObserver: true
  })

  useImperativeHandle(ref, () => ({
    centerItem: index => virtualizer.scrollToIndex(index, { align: "center" })
  }), [virtualizer])

  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) =>
      item.index !== selectedIndex && Math.abs(delta) >= 1 && item.end <= (instance.scrollOffset ?? 0)
    return () => { virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined }
  }, [virtualizer, selectedIndex])

  return (
    <div className="virtualOutlineList" ref={listRef} style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map(item => (
        <div
          className="virtualOutlineRow"
          data-index={item.index}
          key={item.key}
          ref={virtualizer.measureElement}
          style={{ transform: `translateY(${item.start - scrollMargin}px)` }}
        >
          <ItemContent index={item.index} render={children} />
        </div>
      ))}
    </div>
  )
}
