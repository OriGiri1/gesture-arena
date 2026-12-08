import { FilesetResolver, HandLandmarker, type HandLandmarkerResult } from '@mediapipe/tasks-vision'

export interface TrackerFrame {
  result: HandLandmarkerResult
  /** performance.now() when the frame was detected */
  t: number
  /** detectForVideo wall time, for the CV budget overlay */
  inferenceMs: number
  width: number
  height: number
}

export interface HandTracker {
  readonly video: HTMLVideoElement
  readonly delegate: 'GPU' | 'CPU'
  /** Adds a frame listener (starting the shared detection loop if needed); returns its unsubscribe. */
  start(onFrame: (f: TrackerFrame) => void): () => void
  /** Local 2P tracks up to four hands; everything else two. */
  setNumHands(n: number): Promise<void>
  dispose(): void
}

export interface TrackerOptions {
  numHands?: number
  detectHz?: number
  width?: number
  height?: number
}

const BASE = import.meta.env.BASE_URL

async function createLandmarker(numHands: number): Promise<{ lm: HandLandmarker; delegate: 'GPU' | 'CPU' }> {
  const fileset = await FilesetResolver.forVisionTasks(`${BASE}mediapipe/wasm`)
  const make = (delegate: 'GPU' | 'CPU') =>
    HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: `${BASE}mediapipe/hand_landmarker.task`, delegate },
      runningMode: 'VIDEO',
      numHands,
    })
  try {
    return { lm: await make('GPU'), delegate: 'GPU' }
  } catch {
    // Some integrated GPUs / blocklisted drivers refuse WebGL2 compute; CPU still runs ~15–30 FPS.
    return { lm: await make('CPU'), delegate: 'CPU' }
  }
}

/** Opens the webcam and loads the landmarker in parallel. */
export async function createHandTracker(video: HTMLVideoElement, opts: TrackerOptions = {}): Promise<HandTracker> {
  const { numHands = 2, detectHz = 30, width = 640, height = 480 } = opts

  const [cam, model] = await Promise.allSettled([
    navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: width }, height: { ideal: height }, facingMode: 'user' },
      audio: false,
    }),
    createLandmarker(numHands),
  ])
  // Release whichever half succeeded if the other failed, so a retry starts clean.
  if (cam.status === 'rejected' || model.status === 'rejected') {
    if (cam.status === 'fulfilled') for (const track of cam.value.getTracks()) track.stop()
    if (model.status === 'fulfilled') model.value.lm.close()
    throw cam.status === 'rejected' ? cam.reason : (model as PromiseRejectedResult).reason
  }
  const stream = cam.value
  const { lm, delegate } = model.value

  video.srcObject = stream
  video.muted = true
  video.playsInline = true
  await video.play()

  const minGap = 1000 / detectHz - 2 // small slack so 30 Hz cameras aren't skipped every other frame
  let disposed = false
  // One detection loop shared by every listener (cursor, battle, calibration): each frame is detected once.
  const listeners = new Set<(f: TrackerFrame) => void>()
  let handle = 0
  let running = false
  let last = -Infinity
  let lastVideoTime = -1
  const useRvfc = 'requestVideoFrameCallback' in video

  const step = () => {
    if (!running) return
    const now = performance.now()
    if (video.readyState >= 2 && video.currentTime !== lastVideoTime && now - last >= minGap) {
      lastVideoTime = video.currentTime
      last = now
      const result = lm.detectForVideo(video, now)
      const frame = { result, t: now, inferenceMs: performance.now() - now, width: video.videoWidth, height: video.videoHeight }
      for (const l of [...listeners]) l(frame)
    }
    handle = useRvfc ? video.requestVideoFrameCallback(step) : requestAnimationFrame(step)
  }

  return {
    video,
    delegate,
    start(onFrame) {
      listeners.add(onFrame)
      if (!running && !disposed) {
        running = true
        step()
      }
      return () => {
        listeners.delete(onFrame)
        if (listeners.size === 0 && running) {
          running = false
          if (useRvfc) video.cancelVideoFrameCallback(handle)
          else cancelAnimationFrame(handle)
        }
      }
    },
    setNumHands: (numHands) => lm.setOptions({ numHands }),
    dispose() {
      if (disposed) return
      disposed = true
      running = false
      listeners.clear()
      for (const track of stream.getTracks()) track.stop()
      video.srcObject = null
      lm.close()
    },
  }
}

/** Turns a getUserMedia / loader failure into a direction the player can act on. */
export function cameraErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : ''
  switch (name) {
    case 'NotAllowedError':
      return 'Camera blocked. Allow camera access in the address bar, then press Retry.'
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera found. Plug one in, then press Retry.'
    case 'NotReadableError':
      return 'Another app is using the camera. Close it, then press Retry.'
    default:
      return `Couldn't start hand tracking (${err instanceof Error ? err.message : String(err)}). Press Retry.`
  }
}
