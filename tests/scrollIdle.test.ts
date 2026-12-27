import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { noteOutlineScroll, waitForOutlineIdle } from "../src/web/scrollIdle"

describe("incoming sync during mobile scrolling", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }))
    noteOutlineScroll()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("waits for the last scroll without allocating a timer per event", async () => {
    const ready = vi.fn()
    const pending = waitForOutlineIdle()!.then(ready)
    vi.advanceTimersByTime(100)
    for (let i = 0; i < 100; i++) noteOutlineScroll()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(119)
    expect(ready).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await pending
    expect(waitForOutlineIdle()).toBeUndefined()
  })

  it("bounds the delay even when scrolling continues", async () => {
    const pending = waitForOutlineIdle()
    for (let i = 0; i < 8; i++) {
      noteOutlineScroll()
      vi.advanceTimersByTime(100)
    }
    await pending
    expect(vi.getTimerCount()).toBe(0)
  })

  it("caps the preflight wait independently of the merge wait", async () => {
    const ready = vi.fn()
    const pending = waitForOutlineIdle(240)!.then(ready)
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(75)
      noteOutlineScroll()
    }
    await vi.advanceTimersByTimeAsync(14)
    expect(ready).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    await pending
    expect(vi.getTimerCount()).toBe(0)
  })

  it("releases a waiting sync as the tab goes into the background", async () => {
    const pending = waitForOutlineIdle()
    Object.assign(document, { hidden: true })
    document.dispatchEvent(new Event("visibilitychange"))
    await pending
    expect(vi.getTimerCount()).toBe(0)
    expect(waitForOutlineIdle()).toBeUndefined()
  })
})
