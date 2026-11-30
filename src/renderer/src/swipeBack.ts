import { useEffect } from 'react'

/** Touches that start this close to the left edge can swipe back. */
const EDGE = 24
/** Let go past this share of the screen, or flick faster than FLICK px/ms, and it goes back. */
const DISTANCE = 0.35
const FLICK = 0.5
const SETTLE_MS = 200

/**
 * iOS's swipe-from-the-left-edge to go back, for the phone app. A home-screen
 * web app doesn't get the system gesture (Safari's version belongs to the
 * browser, not the page), so this rebuilds it: the recipe follows the finger,
 * the list shows underneath where it was left, and releasing far enough or
 * fast enough finishes the trip back.
 *
 * Only runs in a home-screen app. In a Safari tab the same edge swipe already
 * means "back" to Safari, and the two would fight.
 */
export function useSwipeBack(active: boolean, onBack: () => void): void {
  useEffect(() => {
    if (!active || !isStandalone()) return

    const main = document.querySelector<HTMLElement>('.main')
    const app = document.querySelector<HTMLElement>('.app')
    if (!main || !app) return

    let tracking = false
    let horizontal = false
    let startX = 0
    let startY = 0
    let lastX = 0
    let lastTime = 0
    let velocity = 0

    const place = (x: number, animate: boolean): void => {
      main.style.transition = animate ? `transform ${SETTLE_MS}ms ease-out` : 'none'
      main.style.transform = x ? `translateX(${x}px)` : ''
    }

    const reset = (): void => {
      main.style.transition = ''
      main.style.transform = ''
      app.classList.remove('app--swiping')
    }

    const onStart = (event: TouchEvent): void => {
      const touch = event.touches[0]
      if (event.touches.length !== 1 || touch.clientX > EDGE) return
      tracking = true
      horizontal = false
      startX = lastX = touch.clientX
      startY = touch.clientY
      lastTime = event.timeStamp
      velocity = 0
    }

    const onMove = (event: TouchEvent): void => {
      if (!tracking) return
      const touch = event.touches[0]
      const dx = touch.clientX - startX
      const dy = touch.clientY - startY

      if (!horizontal) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
        // Mostly vertical: it's a scroll, so let it be one.
        if (Math.abs(dy) > Math.abs(dx)) {
          tracking = false
          return
        }
        horizontal = true
        app.classList.add('app--swiping')
      }

      event.preventDefault()
      const elapsed = Math.max(1, event.timeStamp - lastTime)
      velocity = (touch.clientX - lastX) / elapsed
      lastX = touch.clientX
      lastTime = event.timeStamp
      place(Math.max(0, dx), false)
    }

    const onEnd = (): void => {
      if (!tracking) return
      tracking = false
      if (!horizontal) return

      const travelled = lastX - startX
      const goBack = travelled > window.innerWidth * DISTANCE || (velocity > FLICK && travelled > 0)

      if (goBack) {
        place(window.innerWidth, true)
        window.setTimeout(() => {
          onBack()
          // After React has swapped the list back in, so the recipe never
          // flashes back into place on its way out.
          requestAnimationFrame(reset)
        }, SETTLE_MS)
      } else {
        place(0, true)
        window.setTimeout(reset, SETTLE_MS)
      }
    }

    document.addEventListener('touchstart', onStart, { passive: true })
    // Not passive: once the swipe is ours, the page mustn't scroll as well.
    document.addEventListener('touchmove', onMove, { passive: false })
    document.addEventListener('touchend', onEnd)
    document.addEventListener('touchcancel', onEnd)
    return () => {
      document.removeEventListener('touchstart', onStart)
      document.removeEventListener('touchmove', onMove)
      document.removeEventListener('touchend', onEnd)
      document.removeEventListener('touchcancel', onEnd)
      reset()
    }
  }, [active, onBack])
}

function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}
