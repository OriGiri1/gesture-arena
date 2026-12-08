/**
 * Turns MediaPipe hand landmarks into a translation-, scale- and roll-invariant
 * feature vector for the seal classifier.
 *
 * Layout (FEATURE_DIM = 175):
 *   slot 0 (85) | slot 1 (85) | inter-hand (5)
 *   per slot: [present, 21×(x,y,z) normalized, 15 flexion angles, 4 spread angles, sin φ, cos φ]
 *   inter-hand: [wrist Δx, Δy, Δz, index-tip distance, palm-normal dot], all divided by the mean palm scale
 *
 * Hands are slotted by screen x (leftmost → slot 0, a lone hand → slot 0), not by MediaPipe's
 * handedness label, which flips when wrists cross (Bird) or overlap (Dragon, Boar).
 * Math runs in float64 scratch buffers; the only output is the caller's Float32Array.
 */

export interface Landmark {
  x: number
  y: number
  z: number
}

export type Hand = readonly Landmark[]

export const FEATURE_VERSION = 1
export const LANDMARKS = 21
export const HAND_DIM = 1 + LANDMARKS * 3 + 15 + 4 + 2 // 85
export const INTER_DIM = 5
export const FEATURE_DIM = HAND_DIM * 2 + INTER_DIM // 175

const WRIST = 0
const MIDDLE_MCP = 9
const SCALE_POINTS = [5, 9, 13, 17] as const
// Finger chains from the wrist; flexion is measured at each interior joint (3 per finger).
const CHAINS = [
  [0, 1, 2, 3, 4],
  [0, 5, 6, 7, 8],
  [0, 9, 10, 11, 12],
  [0, 13, 14, 15, 16],
  [0, 17, 18, 19, 20],
] as const
// Base → tip vector per finger, for the 4 spread angles between neighbours.
const FINGER_AXES = [
  [2, 4],
  [5, 8],
  [9, 12],
  [13, 16],
  [17, 20],
] as const
const MIN_SCALE = 1e-6

// Scratch: aspect-corrected points (p) and normalized points (r) for up to two hands.
const pA = new Float64Array(LANDMARKS * 3)
const pB = new Float64Array(LANDMARKS * 3)
const rA = new Float64Array(LANDMARKS * 3)
const rB = new Float64Array(LANDMARKS * 3)

/** Angle between vectors u and v in [0, π], stable near 0 and π (unlike acos). */
function angleBetween(ux: number, uy: number, uz: number, vx: number, vy: number, vz: number): number {
  const cx = uy * vz - uz * vy
  const cy = uz * vx - ux * vz
  const cz = ux * vy - uy * vx
  return Math.atan2(Math.hypot(cx, cy, cz), ux * vx + uy * vy + uz * vz)
}

function boneAngle(r: Float64Array, a: number, b: number, c: number): number {
  return angleBetween(
    r[b * 3] - r[a * 3], r[b * 3 + 1] - r[a * 3 + 1], r[b * 3 + 2] - r[a * 3 + 2],
    r[c * 3] - r[b * 3], r[c * 3 + 1] - r[b * 3 + 1], r[c * 3 + 2] - r[b * 3 + 2],
  )
}

/** Fills p with aspect-corrected coords; returns the palm scale s (0 if the hand is degenerate). */
function loadHand(hand: Hand, aspect: number, p: Float64Array): number {
  for (let i = 0; i < LANDMARKS; i++) {
    const l = hand[i]
    p[i * 3] = l.x * aspect
    p[i * 3 + 1] = l.y
    p[i * 3 + 2] = l.z * aspect
  }
  let s = 0
  for (const k of SCALE_POINTS) {
    s += Math.hypot(p[k * 3] - p[0], p[k * 3 + 1] - p[1], p[k * 3 + 2] - p[2])
  }
  s /= SCALE_POINTS.length
  return s > MIN_SCALE ? s : 0
}

/** Writes one 85-wide hand slot starting at `o`. */
function writeHand(p: Float64Array, s: number, r: Float64Array, out: Float32Array, o: number): void {
  const wx = p[WRIST * 3], wy = p[WRIST * 3 + 1], wz = p[WRIST * 3 + 2]
  for (let i = 0; i < LANDMARKS; i++) {
    r[i * 3] = (p[i * 3] - wx) / s
    r[i * 3 + 1] = (p[i * 3 + 1] - wy) / s
    r[i * 3 + 2] = (p[i * 3 + 2] - wz) / s
  }
  // Roll so wrist → middle MCP points up (−y in image space).
  const phi = Math.atan2(r[MIDDLE_MCP * 3], -r[MIDDLE_MCP * 3 + 1])
  const c = Math.cos(-phi), sn = Math.sin(-phi)

  out[o] = 1
  for (let i = 0; i < LANDMARKS; i++) {
    const x = r[i * 3], y = r[i * 3 + 1]
    out[o + 1 + i * 3] = x * c - y * sn
    out[o + 2 + i * 3] = x * sn + y * c
    out[o + 3 + i * 3] = r[i * 3 + 2]
  }

  // Angles are rotation-invariant, so measure them on r (before roll).
  let k = o + 1 + LANDMARKS * 3
  for (const ch of CHAINS) {
    for (let j = 1; j <= 3; j++) out[k++] = boneAngle(r, ch[j - 1], ch[j], ch[j + 1]) / Math.PI
  }
  for (let f = 0; f < 4; f++) {
    const [a0, a1] = FINGER_AXES[f]
    const [b0, b1] = FINGER_AXES[f + 1]
    out[k++] = angleBetween(
      r[a1 * 3] - r[a0 * 3], r[a1 * 3 + 1] - r[a0 * 3 + 1], r[a1 * 3 + 2] - r[a0 * 3 + 2],
      r[b1 * 3] - r[b0 * 3], r[b1 * 3 + 1] - r[b0 * 3 + 1], r[b1 * 3 + 2] - r[b0 * 3 + 2],
    ) / Math.PI
  }
  out[k++] = Math.sin(phi)
  out[k] = Math.cos(phi)
}

/** Unit palm normal (wrist→index MCP × wrist→pinky MCP), written into n[0..2]. */
function palmNormal(p: Float64Array, n: number[]): void {
  const ax = p[15] - p[0], ay = p[16] - p[1], az = p[17] - p[2] // landmark 5
  const bx = p[51] - p[0], by = p[52] - p[1], bz = p[53] - p[2] // landmark 17
  const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx
  const len = Math.hypot(x, y, z) || 1
  n[0] = x / len
  n[1] = y / len
  n[2] = z / len
}
const nA = [0, 0, 0]
const nB = [0, 0, 0]

/**
 * Extracts the 175-D feature vector. `width`/`height` are the video frame size, used to
 * undo MediaPipe's per-axis normalization. Absent or degenerate hands leave zeroed slots.
 */
export function extractFeatures(
  hands: readonly Hand[],
  width: number,
  height: number,
  out: Float32Array = new Float32Array(FEATURE_DIM),
): Float32Array {
  if (out.length !== FEATURE_DIM) throw new RangeError(`out must have length ${FEATURE_DIM}`)
  if (!(width > 0 && height > 0)) throw new RangeError('width and height must be positive')
  out.fill(0)
  const aspect = width / height

  // Load up to two usable hands; drop degenerate ones so a lone good hand lands in slot 0.
  let sA = 0, sB = 0
  let count = 0
  for (const hand of hands) {
    if (count === 2) break
    if (hand.length < LANDMARKS) continue
    if (count === 0) {
      sA = loadHand(hand, aspect, pA)
      if (sA) count = 1
    } else {
      sB = loadHand(hand, aspect, pB)
      if (sB) count = 2
    }
  }
  if (count === 0) return out
  if (count === 1) {
    writeHand(pA, sA, rA, out, 0)
    return out
  }

  // Slot by screen x of the wrist.
  const swap = pB[0] < pA[0]
  const p0 = swap ? pB : pA, s0 = swap ? sB : sA
  const p1 = swap ? pA : pB, s1 = swap ? sA : sB
  writeHand(p0, s0, rA, out, 0)
  writeHand(p1, s1, rB, out, HAND_DIM)

  const sMean = (s0 + s1) / 2
  const o = HAND_DIM * 2
  out[o] = (p1[0] - p0[0]) / sMean
  out[o + 1] = (p1[1] - p0[1]) / sMean
  out[o + 2] = (p1[2] - p0[2]) / sMean
  out[o + 3] = Math.hypot(p1[24] - p0[24], p1[25] - p0[25], p1[26] - p0[26]) / sMean // landmark 8
  palmNormal(p0, nA)
  palmNormal(p1, nB)
  out[o + 4] = nA[0] * nB[0] + nA[1] * nB[1] + nA[2] * nB[2]
  return out
}

/** Horizontally mirrors hands (x → 1 − x). Used by the Trainer to export left/right-swapped samples. */
export function mirrorHands(hands: readonly Hand[]): Landmark[][] {
  return hands.map((h) => h.map((l) => ({ x: 1 - l.x, y: l.y, z: l.z })))
}
