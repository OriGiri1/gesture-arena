import { describe, expect, it } from 'vitest'
import { ik } from './puppet'

describe('ik', () => {
  it('keeps both bones their length and bends the knee toward +x', () => {
    const hip: [number, number] = [0, -54], foot: [number, number] = [10, 0]
    const knee = ik(hip, foot, 28, 27, 1)
    expect(Math.hypot(knee[0] - hip[0], knee[1] - hip[1])).toBeCloseTo(28)
    expect(Math.hypot(foot[0] - knee[0], foot[1] - knee[1])).toBeCloseTo(27, 0)
    expect(knee[0]).toBeGreaterThan(5) // in front of the hip→foot line
  })

  it('straightens instead of failing when the target is out of reach', () => {
    const knee = ik([0, 0], [0, 200], 28, 27, 1)
    expect(knee[1]).toBeCloseTo(28, 0)
  })
})
