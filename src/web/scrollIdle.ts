// The scroll handler only advances a timestamp. A sync can wait for a
// quiet interval without creating a timer per scroll or starving on a fling.
const quietMs = 120
let quietAfter = 0

export function noteOutlineScroll() {
  quietAfter = performance.now() + quietMs
}

export function isOutlineScrolling() {
  return performance.now() < quietAfter
}

export function waitForOutlineIdle(maxWaitMs = 800) {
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
