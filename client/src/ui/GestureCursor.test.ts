import { describe, expect, it } from 'vitest'
import { cursorPoint, isFist } from './GestureCursor'
import type { Landmark } from '../cv/landmarkNormalizer'

// Upright hand, wrist at the bottom: finger joints step upward unless curled back toward the wrist.
function hand(curled: boolean): Landmark[] {
  const pts: Landmark[] = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.8, z: 0 }))
  const fingers = [[5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]]
  fingers.forEach((f, i) => {
    const x = 0.44 + i * 0.04
    pts[f[0]] = { x, y: 0.65, z: 0 }
    pts[f[1]] = { x, y: 0.55, z: 0 }
    pts[f[2]] = { x, y: curled ? 0.6 : 0.47, z: 0 }
    pts[f[3]] = { x, y: curled ? 0.68 : 0.4, z: 0 }
  })
  return pts
}

describe('gesture cursor', () => {
  it('tells a fist from an open hand', () => {
    expect(isFist(hand(true))).toBe(true)
    expect(isFist(hand(false))).toBe(false)
  })

  it('mirrors x and stretches the central frame to the screen edges', () => {
    const h = hand(false)
    h[9] = { x: 0.8, y: 0.15, z: 0 }
    expect(cursorPoint(h)).toEqual([0, 0])
    h[9] = { x: 0.2, y: 0.75, z: 0 }
    const [x, y] = cursorPoint(h)
    expect(x).toBeCloseTo(1)
    expect(y).toBeCloseTo(1)
  })
})
