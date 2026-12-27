// Only delay expensive incoming merges. The scroll handler never schedules
// work or measures layout. A continuous fling cannot starve synchronization.
const quietMs = 120
const maxWaitMs = 800
let quietAfter = 0

export function noteOutlineScroll() {
  quietAfter = performance.now() + quietMs
}

export function waitForOutlineIdle() {
  const now = performance.now()
  if (now >= quietAfter || document.hidden) return
  const deadline = now + maxWaitMs
  return new Promise<void>(resolve => {
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      clearTimeout(timer)
      const delay = Math.min(quietAfter, deadline) - performance.now()
      if (delay > 0 && !document.hidden) {
        timer = setTimeout(check, Math.ceil(delay))
        return
      }
      document.removeEventListener("visibilitychange", check)
      resolve()
    }
    document.addEventListener("visibilitychange", check)
    check()
  })
}
