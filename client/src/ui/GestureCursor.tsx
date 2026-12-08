import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { Landmark } from '../cv/landmarkNormalizer'
import { cursorStore, getCamera } from '../cv/sharedCamera'

const DWELL_MS = 600
const LOST_MS = 500
const TARGETS = 'button:not(:disabled), a[href], [role=tab], label, summary'

const dist = (a: Landmark, b: Landmark) => Math.hypot(a.x - b.x, a.y - b.y)

/** A fist: at least three of index..pinky have their tip closer to the wrist than their middle joint. */
export function isFist(h: readonly Landmark[]): boolean {
  let curled = 0
  for (const [tip, pip] of [[8, 6], [12, 10], [16, 14], [20, 18]]) if (dist(h[tip], h[0]) < dist(h[pip], h[0])) curled++
  return curled >= 3
}

/**
 * Screen position (0..1) from the middle knuckle, which stays put when the fist closes. Mirrored like
 * the camera view, and the central 60% of the frame spans the whole screen so edges are reachable.
 */
export function cursorPoint(h: readonly Landmark[]): [number, number] {
  const clamp = (v: number) => Math.min(1, Math.max(0, v))
  return [clamp((1 - h[9].x - 0.2) / 0.6), clamp((h[9].y - 0.15) / 0.6)]
}

/** Hands-free pointer: move an open hand to aim, close the fist for 0.6 s to press what's under it. */
export function GestureCursor() {
  const on = useSyncExternalStore(cursorStore.subscribe, cursorStore.handsFree)
  const ref = useRef<HTMLDivElement>(null)
  const ringRef = useRef<SVGCircleElement>(null)

  useEffect(() => {
    if (!on) return
    let stop: (() => void) | null = null
    let cancelled = false
    let x = 0.5
    let y = 0.5
    let seenAt = 0
    let fistSince = 0
    let armed = true // an open hand re-arms after each press, so one long fist presses once
    let hovered: Element | null = null

    const setHover = (el: Element | null) => {
      if (el === hovered) return
      hovered?.removeAttribute('data-gesture-hover')
      el?.setAttribute('data-gesture-hover', '')
      hovered = el
    }

    getCamera()
      .then((tracker) => {
        if (cancelled) return
        stop = tracker.start((f) => {
          const el = ref.current
          if (!el) return
          const hand = f.result.landmarks[0]
          if (cursorStore.blocked() || (!hand && f.t - seenAt > LOST_MS)) {
            el.style.opacity = '0'
            setHover(null)
            fistSince = 0
            return
          }
          if (!hand) return
          seenAt = f.t
          const [tx, ty] = cursorPoint(hand)
          x += (tx - x) * 0.35
          y += (ty - y) * 0.35
          const px = x * innerWidth
          const py = y * innerHeight
          el.style.opacity = '1'
          el.style.transform = `translate(${px}px, ${py}px)`

          const target = document.elementFromPoint(px, py)?.closest(TARGETS) ?? null
          setHover(target)
          const fist = isFist(hand)
          if (!fist) {
            armed = true
            fistSince = 0
          } else if (armed && target) {
            fistSince ||= f.t
            if (f.t - fistSince >= DWELL_MS) {
              armed = false
              fistSince = 0
              ;(target as HTMLElement).click()
            }
          } else fistSince = 0
          const progress = fistSince ? Math.min(1, (f.t - fistSince) / DWELL_MS) : 0
          ringRef.current?.setAttribute('stroke-dashoffset', String(100 - progress * 100))
        })
      })
      .catch(() => cursorStore.setHandsFree(false))

    return () => {
      cancelled = true
      stop?.()
      setHover(null)
    }
  }, [on])

  if (!on) return null
  return (
    <div ref={ref} aria-hidden className="pointer-events-none fixed top-0 left-0 z-[100] -mt-6 -ml-6 opacity-0 transition-opacity">
      <svg viewBox="0 0 48 48" className="size-12">
        <circle cx="24" cy="24" r="16" fill="none" stroke="var(--color-washi)" strokeWidth="3" opacity="0.85" />
        <circle
          ref={ringRef}
          cx="24"
          cy="24"
          r="16"
          fill="none"
          stroke="var(--color-kinpaku)"
          strokeWidth="5"
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray="100"
          strokeDashoffset="100"
          transform="rotate(-90 24 24)"
        />
        <circle cx="24" cy="24" r="3" fill="var(--color-hanko)" />
      </svg>
    </div>
  )
}
