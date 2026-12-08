import { describe, expect, it } from 'vitest'
import { MotionReader } from './motionReader'
import type { Hand } from './landmarkNormalizer'

const FRAME = 1000 / 30
// Display x → raw x: the picture is mirrored.
const hand = (dispX: number, y = 0.5): Hand => Array.from({ length: 21 }, () => ({ x: 1 - dispX, y, z: 0 }))

function feed(m: MotionReader, path: [number, number][], t0 = 0) {
  return path.map(([x, y], i) => m.update([hand(x, y)], t0 + i * FRAME))
}

describe('MotionReader', () => {
  it('stands in the centre, walks forward right of it and back left of it (p1 faces right)', () => {
    const m = new MotionReader([0, 1], 1)
    expect(feed(m, Array(5).fill([0.5, 0.5])).at(-1)!.move).toBe(0)
    expect(feed(m, Array(8).fill([0.7, 0.5]), 1000).at(-1)!.move).toBe(1)
    expect(feed(m, Array(8).fill([0.3, 0.5]), 2000).at(-1)!.move).toBe(-1)
  })

  it('a calibrated rest point is "stand still", even off-centre', () => {
    const m = new MotionReader([0, 1], 1, 0.7)
    expect(feed(m, Array(8).fill([0.7, 0.5])).at(-1)!.move).toBe(0)
    expect(feed(m, Array(8).fill([0.5, 0.5]), 1000).at(-1)!.move).toBe(-1)
  })

  it('a player facing left walks forward when the hand goes left', () => {
    const m = new MotionReader([0.54, 1], -1)
    expect(feed(m, Array(8).fill([0.62, 0.5])).at(-1)!.move).toBe(1)
  })

  it('hysteresis: once walking, a hand drifting just inside the zone keeps walking', () => {
    const m = new MotionReader([0, 1], 1)
    feed(m, Array(8).fill([0.65, 0.5]))
    expect(feed(m, Array(8).fill([0.605, 0.5]), 1000).at(-1)!.move).toBe(1) // 0.105 > 0.12 − 0.03
    expect(feed(m, Array(8).fill([0.58, 0.5]), 2000).at(-1)!.move).toBe(0)
  })

  it('an upward flick jumps once and blocks seal reading while fast', () => {
    const m = new MotionReader([0, 1], 1)
    feed(m, Array(4).fill([0.5, 0.6]))
    const out = feed(m, [[0.5, 0.5], [0.5, 0.38], [0.5, 0.26], [0.5, 0.2]], 4 * FRAME)
    expect(out.filter((o) => o.jump)).toHaveLength(1)
    expect(out.some((o) => o.fast)).toBe(true)
  })

  it('a sideways flick dashes that way, relative to facing', () => {
    const m = new MotionReader([0.54, 1], -1)
    feed(m, Array(4).fill([0.85, 0.5]))
    const out = feed(m, [[0.78, 0.5], [0.7, 0.5], [0.62, 0.5]], 4 * FRAME) // leftward = toward the opponent
    expect(out.find((o) => o.dash)?.dash).toBe(1)
  })

  it('a second hand appearing is not a flick, and no hands means stand still', () => {
    const m = new MotionReader([0, 1], 1)
    feed(m, Array(6).fill([0.2, 0.5]))
    const two = [hand(0.2), hand(0.8)]
    const out = [0, 1, 2, 3].map((i) => m.update(two, 1000 + i * FRAME))
    expect(out.every((o) => !o.dash && !o.jump)).toBe(true)
    expect(m.update([], 2000)).toEqual({ move: 0, dash: 0, jump: false, fast: false })
  })
})
