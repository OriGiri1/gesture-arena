/**
 * One camera + landmarker for the whole app, so hands-free navigation, calibration and fights
 * share a single stream and detection loop instead of reopening the camera on every screen.
 */
import { createHandTracker, type HandTracker } from './handTracker'
import { skills } from '../shared/skills'

let pending: Promise<HandTracker> | null = null

/** Starts the camera on first call; a failed start can be retried by calling again. */
export function getCamera(): Promise<HandTracker> {
  if (!pending) {
    const video = document.createElement('video')
    video.className = 'pointer-events-none fixed size-px opacity-0'
    video.setAttribute('aria-hidden', 'true')
    document.body.appendChild(video)
    pending = createHandTracker(video, { detectHz: skills.lock.detectHz }).catch((e: unknown) => {
      video.remove()
      pending = null
      throw e
    })
  }
  return pending
}

// --- hands-free cursor state (a tiny external store for useSyncExternalStore) ---

let handsFree = false
let blocks = 0
const subs = new Set<() => void>()
const notify = () => subs.forEach((f) => f())

export const cursorStore = {
  subscribe(f: () => void) {
    subs.add(f)
    return () => void subs.delete(f)
  },
  handsFree: () => handsFree,
  blocked: () => blocks > 0,
  setHandsFree(on: boolean) {
    handsFree = on
    notify()
  },
}

/**
 * Turns the cursor off while a screen reads seals (a fist is also the Dog seal).
 * Returns an idempotent release.
 */
export function blockCursor(): () => void {
  blocks++
  notify()
  let released = false
  return () => {
    if (released) return
    released = true
    blocks--
    notify()
  }
}
