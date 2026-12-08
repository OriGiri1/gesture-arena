/**
 * Hand position → movement. The seal classifier ignores where a hand is (its features are
 * wrist-relative and scale-normalized), so position is a free second channel: where your hand is
 * moves your fighter, and its shape casts.
 *
 *   walk:  the hand left / centre / right of the rest point (with hysteresis so it doesn't chatter)
 *   jump:  a quick upward flick
 *   dash:  a quick sideways flick, in that direction
 *
 * Coordinates are display-space (the camera picture is mirrored, so display x = 1 − raw x).
 * The rest point ("stand still") is where Calibrate saw the hands held up; without it, the centre of
 * the player's region.
 */
import type { Hand } from './landmarkNormalizer'

export const MOTION = {
  /** Walk zone edge, as a share of the region's width from its centre. */
  zone: 0.12,
  /** The zone edge moves back by this much once you're walking, so jitter can't toggle it. */
  hysteresis: 0.03,
  /** Upward speed that counts as a jump flick, frame-heights per second. */
  jumpSpeed: 1.6,
  /** Sideways speed that counts as a dash flick, frame-widths per second. */
  dashSpeed: 2.0,
  /** Above this speed the hand is too blurred to read a seal: the frame counts as idle. */
  gateSpeed: 1.2,
  /** After a flick, the hand coming back can't fire another one. */
  refractoryMs: 400,
} as const

export interface MotionOut {
  /** Relative to facing: +1 toward the opponent. */
  move: -1 | 0 | 1
  dash: -1 | 0 | 1
  jump: boolean
  /** Moving too fast to read a seal from this frame. */
  fast: boolean
}

const STILL: MotionOut = { move: 0, dash: 0, jump: false, fast: false }
const HISTORY = 4 // velocity over the last 3 frame intervals

export class MotionReader {
  private readonly center: number
  private readonly width: number
  private readonly facing: 1 | -1
  private readonly xs: number[] = []
  private readonly ys: number[] = []
  private readonly ts: number[] = []
  private move: -1 | 0 | 1 = 0
  private smoothX = 0
  private handCount = 0
  private lastFlick = -Infinity

  /**
   * @param region display-x span this player's hands live in ([0, 1] for one player per camera)
   * @param facing +1 when "toward the opponent" is display-right
   * @param rest display x where this player's hands rest, from Calibrate
   */
  constructor(region: readonly [number, number], facing: 1 | -1, rest?: number) {
    this.center = rest ?? (region[0] + region[1]) / 2
    this.width = region[1] - region[0]
    this.facing = facing
  }

  update(hands: readonly Hand[], t: number): MotionOut {
    if (hands.length === 0) {
      this.reset(0)
      return STILL
    }
    let x = 0, y = 0
    for (const h of hands) {
      x += 1 - h[9].x // middle knuckle: steadier than the wrist while forming seals
      y += h[9].y
    }
    x /= hands.length
    y /= hands.length
    // A second hand appearing jumps the midpoint; that's not a flick.
    if (hands.length !== this.handCount) {
      this.reset(hands.length)
      this.smoothX = x
    }

    this.xs.push(x)
    this.ys.push(y)
    this.ts.push(t)
    if (this.ts.length > HISTORY) {
      this.xs.shift()
      this.ys.shift()
      this.ts.shift()
    }
    this.smoothX += 0.5 * (x - this.smoothX)

    // Walk zones, relative to facing.
    const u = ((this.smoothX - this.center) / this.width) * this.facing
    const { zone, hysteresis } = MOTION
    if (this.move === 0) this.move = u > zone ? 1 : u < -zone ? -1 : 0
    else if (this.move === 1 && u < zone - hysteresis) this.move = u < -zone ? -1 : 0
    else if (this.move === -1 && u > -zone + hysteresis) this.move = u > zone ? 1 : 0

    let vx = 0, vy = 0
    const n = this.ts.length
    if (n === HISTORY) {
      const dt = (this.ts[n - 1] - this.ts[0]) / 1000
      if (dt > 0) {
        vx = (this.xs[n - 1] - this.xs[0]) / dt
        vy = (this.ys[n - 1] - this.ys[0]) / dt
      }
    }

    let jump = false
    let dash: -1 | 0 | 1 = 0
    if (t - this.lastFlick > MOTION.refractoryMs) {
      if (-vy > MOTION.jumpSpeed) jump = true // image y grows downward
      else if (Math.abs(vx) > MOTION.dashSpeed) dash = (Math.sign(vx) * this.facing) as -1 | 1
      if (jump || dash) this.lastFlick = t
    }
    return { move: this.move, dash, jump, fast: Math.hypot(vx, vy) > MOTION.gateSpeed }
  }

  private reset(count: number) {
    this.xs.length = this.ys.length = this.ts.length = 0
    this.handCount = count
    if (count === 0) this.move = 0
  }
}
