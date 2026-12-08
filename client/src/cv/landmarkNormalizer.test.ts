import { describe, expect, it } from 'vitest'
import { extractFeatures, FEATURE_DIM, HAND_DIM, mirrorHands, type Landmark } from './landmarkNormalizer'

const W = 640
const H = 480
const ASPECT = W / H
const ANGLES = 1 + 63 // first angle index within a slot
const SIN = HAND_DIM - 2
const COS = HAND_DIM - 1

type P3 = [number, number, number]

/** A hand in aspect-corrected units (height = 1), wrist at the origin, fingers pointing up (−y). */
function canonicalHand(): P3[] {
  const pts: P3[] = [[0, 0, 0]]
  // thumb 1–4 sweeping out to the side
  pts.push([0.35, -0.25, -0.02], [0.6, -0.45, -0.03], [0.78, -0.62, -0.04], [0.92, -0.78, -0.05])
  const bases = [-0.35, -0.1, 0.12, 0.32]
  const lens = [0.42, 0.46, 0.43, 0.34]
  bases.forEach((bx, f) => {
    const mcpY = -1 + f * 0.06
    pts.push([bx * 0.6 + 0.1, mcpY, 0.01 * f])
    for (let j = 1; j <= 3; j++) pts.push([bx * 0.6 + 0.1 + bx * 0.05 * j, mcpY - lens[f] * j * 0.9, 0.01 * f - 0.01 * j])
  })
  return pts
}

/** Places a canonical hand in the frame: scale k, roll θ, offset (ox, oy, oz) in aspect units → MediaPipe coords. */
function place(pts: P3[], k: number, theta: number, ox: number, oy: number, oz = 0): Landmark[] {
  const c = Math.cos(theta), s = Math.sin(theta)
  return pts.map(([x, y, z]) => {
    const X = k * (x * c - y * s) + ox
    const Y = k * (x * s + y * c) + oy
    const Z = k * z + oz
    return { x: X / ASPECT, y: Y, z: Z / ASPECT }
  })
}

const feats = (hands: Landmark[][]) => extractFeatures(hands, W, H, new Float32Array(FEATURE_DIM))

function expectClose(a: Float32Array, b: Float32Array, skip: ReadonlySet<number> = new Set()) {
  for (let i = 0; i < a.length; i++) {
    if (skip.has(i)) continue
    expect(Math.abs(a[i] - b[i]), `feature ${i}`).toBeLessThan(1e-5)
  }
}

describe('extractFeatures', () => {
  const hand = canonicalHand()
  const base = feats([place(hand, 0.2, 0, 0.5, 0.6)])

  it('has the documented layout', () => {
    expect(base.length).toBe(FEATURE_DIM)
    expect(base[0]).toBe(1)
    expect(base[HAND_DIM]).toBe(0) // slot 1 empty
    expect(Array.from(base.subarray(HAND_DIM))).toEqual(new Array(FEATURE_DIM - HAND_DIM).fill(0))
  })

  it('is invariant to translation', () => {
    expectClose(base, feats([place(hand, 0.2, 0, 0.9, 0.35, 0.05)]))
  })

  it('is invariant to scale (distance from camera)', () => {
    expectClose(base, feats([place(hand, 0.11, 0, 0.5, 0.6)]))
    expectClose(base, feats([place(hand, 0.33, 0, 0.5, 0.6)]))
  })

  it('is invariant to in-plane roll, and reports the roll as sin/cos', () => {
    const theta = 0.7
    const rolled = feats([place(hand, 0.2, theta, 0.5, 0.6)])
    expectClose(base, rolled, new Set([SIN, COS]))
    // φ is the roll of the canonical hand plus θ.
    const phi0 = Math.atan2(base[SIN], base[COS])
    const phi1 = Math.atan2(rolled[SIN], rolled[COS])
    expect(phi1 - phi0).toBeCloseTo(theta, 5)
  })

  it('measures joint flexion: straight ≈ 0, right angle = 0.5', () => {
    const bent = canonicalHand()
    // Index finger: landmarks 5–8. Bend the last bone 90° toward the camera.
    const [x7, y7, z7] = bent[7]
    bent[8] = [x7, y7, z7 - 0.3]
    const f = feats([place(bent, 0.2, 0, 0.5, 0.6)])
    const straightIndexDip = base[ANGLES + 5] // index chain: joints at 5, 6, 7 → offsets 3, 4, 5
    expect(straightIndexDip).toBeLessThan(0.05)
    // Bone 6→7 vs 7→8: the original 6→7 is mostly −y; 7→8 is now pure −z.
    expect(f[ANGLES + 5]).toBeGreaterThan(0.45)
    expect(f[ANGLES + 5]).toBeLessThan(0.55)
  })

  it('slots two hands by screen x regardless of detection order', () => {
    const left = place(hand, 0.2, 0, 0.25, 0.6)
    const right = place(hand, 0.2, 0.3, 0.75, 0.6)
    const a = feats([left, right])
    const b = feats([right, left])
    expectClose(a, b)
    expect(a[0]).toBe(1)
    expect(a[HAND_DIM]).toBe(1)
    expect(a[HAND_DIM * 2]).toBeGreaterThan(0) // wrist Δx points from slot 0 to slot 1
  })

  it('skips degenerate hands so a lone good hand lands in slot 0', () => {
    const flat = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 }))
    expectClose(base, feats([flat, place(hand, 0.2, 0, 0.5, 0.6)]))
  })

  it('returns zeros when no hand is visible', () => {
    expect(feats([]).every((v) => v === 0)).toBe(true)
  })

  it('mirroring twice is the identity', () => {
    const two = [place(hand, 0.2, 0, 0.3, 0.6), place(hand, 0.18, 0.2, 0.7, 0.55)]
    expectClose(feats(two), feats(mirrorHands(mirrorHands(two))))
  })

  it('mirroring changes the features (left/right are learned, not assumed)', () => {
    const m = feats(mirrorHands([place(hand, 0.2, 0, 0.5, 0.6)]))
    expect(Math.abs(m[1 + 4 * 3] - base[1 + 4 * 3])).toBeGreaterThan(0.1) // thumb tip x flips
  })

  it('rejects a wrongly sized output buffer', () => {
    expect(() => extractFeatures([], W, H, new Float32Array(10))).toThrow(RangeError)
  })
})
