import { HAND_CHAINS } from '../cv/sealReader'
import type { TrackerFrame } from '../cv/handTracker'

/** Draws the dimmed camera frame, brush skeletons and an optional gold lock ring (0–1). Mirror the canvas with CSS. */
export function drawCameraFrame(canvas: HTMLCanvasElement, video: HTMLVideoElement, f: TrackerFrame, lockProgress = 0, gapLeft = 0): void {
  if (canvas.width !== f.width) canvas.width = f.width
  if (canvas.height !== f.height) canvas.height = f.height
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(video, 0, 0, f.width, f.height)
  ctx.fillStyle = 'rgba(19,25,39,0.35)'
  ctx.fillRect(0, 0, f.width, f.height)
  ctx.strokeStyle = '#e9e2d0'
  ctx.lineWidth = 4
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  const hands = f.result.landmarks
  for (const h of hands) {
    ctx.beginPath()
    for (const chain of HAND_CHAINS) {
      ctx.moveTo(h[chain[0]].x * f.width, h[chain[0]].y * f.height)
      for (let i = 1; i < chain.length; i++) ctx.lineTo(h[chain[i]].x * f.width, h[chain[i]].y * f.height)
    }
    ctx.stroke()
  }
  if (lockProgress > 0 && hands[0]) {
    ctx.strokeStyle = '#c8a04a'
    ctx.lineWidth = 7
    ctx.beginPath()
    ctx.arc(hands[0][9].x * f.width, hands[0][9].y * f.height, 70, -Math.PI / 2, -Math.PI / 2 + lockProgress * Math.PI * 2)
    ctx.stroke()
  }
  if (gapLeft > 0 && hands[0]) {
    // Time left to lock the next seal of a sequence: a thin ring that shrinks to nothing.
    ctx.strokeStyle = 'rgba(233,226,208,0.6)'
    ctx.lineWidth = 3
    ctx.beginPath()
    ctx.arc(hands[0][9].x * f.width, hands[0][9].y * f.height, 84, -Math.PI / 2, -Math.PI / 2 + gapLeft * Math.PI * 2)
    ctx.stroke()
  }
}
