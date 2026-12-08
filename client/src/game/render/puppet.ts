/**
 * Brush-stroke fighter puppet. Two-bone IK legs and arms, posed per state and eased toward the
 * target pose so states blend instead of snapping:
 *   idle (breathing), walk / back-walk, dash (streamlined, with afterimages drawn by the caller),
 *   air (tuck), seal (hands together in front of the chest), release (thrust), guard (crossed
 *   forearms), charge (crouch, palms low), hit (flung back).
 * Local coordinates: origin between the feet, y up is negative, facing +x before `dir` mirrors it.
 */
import type { Graphics } from 'pixi.js'

export interface PoseInput {
  /** Relative walk intent on the ground: +1 toward the opponent. */
  walk: -1 | 0 | 1
  air: boolean
  dash: boolean
  /** Forming seals / winding up a technique. */
  seal: boolean
  /** 0…1: arm thrust right after a release. */
  release: number
  guard: boolean
  charge: boolean
  /** 0…1: recoil from a hit. */
  hit: number
}

type V = [number, number]

const THIGH = 28, SHIN = 27, UPPER = 23, FORE = 22
const lerp = (a: number, b: number, k: number) => a + (b - a) * k

/** Knee / elbow of a two-bone chain from a toward b. bend +1 puts the joint on the +x side. */
export function ik(a: V, b: V, l1: number, l2: number, bend: number): V {
  const dx = b[0] - a[0], dy = b[1] - a[1]
  const d = Math.min(l1 + l2 - 0.01, Math.max(Math.abs(l1 - l2) + 0.01, Math.hypot(dx, dy)))
  const cos = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)
  const ang = Math.atan2(dy, dx) - bend * Math.acos(Math.max(-1, Math.min(1, cos)))
  return [a[0] + Math.cos(ang) * l1, a[1] + Math.sin(ang) * l1]
}

export class Puppet {
  // Eased joint targets (facing-right coordinates).
  private hip: V = [0, -54]
  private lean = 0
  private footF: V = [16, 0]
  private footB: V = [-14, 0]
  private handF: V = [18, -72]
  private handB: V = [-6, -70]
  private phase = 0
  private time = 0

  /** Where the front hand is, in local (mirrored) coordinates: muzzle flashes and hand glow start here. */
  handPos(dir: number): V {
    return [this.handF[0] * dir, this.handF[1]]
  }

  update(p: PoseInput, dt: number) {
    this.time += dt
    if (p.walk !== 0 && !p.air) this.phase += dt * (p.walk > 0 ? 11 : 9)
    const k = Math.min(1, dt * 18)

    let crouch = 0, lean = 0
    let fF: V = [16, 0], fB: V = [-14, 0]
    let hF: V = [18, -72 + Math.sin(this.time * 2.2) * 2], hB: V = [-6, -70 + Math.sin(this.time * 2.2 + 1) * 2]

    if (p.walk !== 0 && !p.air) {
      const s = Math.sin(this.phase), c = Math.cos(this.phase)
      fF = [2 + s * 20, -Math.max(0, c) * 12]
      fB = [2 - s * 20, -Math.max(0, -c) * 12]
      lean = p.walk * 4
      hF = [14 - s * 10, -70]
      hB = [-4 + s * 10, -70]
    }
    if (p.air) {
      fF = [10, -30]
      fB = [-12, -22]
      hF = [16, -114]
      hB = [-18, -96]
    }
    if (p.dash) {
      fF = [28, 0]
      fB = [-34, -8]
      lean = 16
      hF = [-24, -72]
      hB = [-30, -78]
    }
    if (p.charge) {
      crouch = 10
      hF = [26, -48]
      hB = [-20, -48]
    }
    if (p.guard) {
      lean = -2
      hF = [28, -104]
      hB = [26, -84]
    }
    if (p.seal) {
      hF = [22, -90]
      hB = [19, -87]
    }
    if (p.release > 0) {
      hF = [lerp(22, 50, Math.min(1, p.release * 2)), -94]
      hB = [-10, -82]
      lean = 6
    }
    if (p.hit > 0.05) {
      lean = -12 * p.hit
      hF = [-12, -102]
      hB = [-24, -92]
    }

    this.hip = [lerp(this.hip[0], lean * 0.4, k), lerp(this.hip[1], -54 + crouch, k)]
    this.lean = lerp(this.lean, lean, k)
    for (const [cur, tgt] of [[this.footF, fF], [this.footB, fB], [this.handF, hF], [this.handB, hB]] as [V, V][]) {
      cur[0] = lerp(cur[0], tgt[0], k)
      cur[1] = lerp(cur[1], tgt[1], k)
    }
  }

  /** Draws the puppet at local x offset `ox` (afterimages and clones pass an offset and lower alpha). */
  draw(g: Graphics, dir: number, ink: number, sash: number, alpha = 1, ox = 0) {
    const X = (v: V): V => [ox + v[0] * dir, v[1]]
    const hip = this.hip
    const neck: V = [hip[0] + this.lean * 1.1, hip[1] - 48]
    const head: V = [neck[0] + this.lean * 0.3, neck[1] - 18]
    const shoulder: V = [neck[0], neck[1] + 6]
    const hipF: V = [hip[0] + 5, hip[1]], hipB: V = [hip[0] - 5, hip[1]]

    const limb = (a: V, j: V, b: V, w: number, a2: number) => {
      const [ax, ay] = X(a), [jx, jy] = X(j), [bx, by] = X(b)
      g.moveTo(ax, ay).lineTo(jx, jy).lineTo(bx, by).stroke({ width: w, color: ink, alpha: alpha * a2, cap: 'round', join: 'round' })
    }

    // Back limbs first, slightly dimmer, so the silhouette reads in depth.
    limb(hipB, ik(hipB, this.footB, THIGH, SHIN, 1), this.footB, 10, 0.75)
    limb(shoulder, ik(shoulder, this.handB, UPPER, FORE, -1), this.handB, 8, 0.75)
    limb(hipF, ik(hipF, this.footF, THIGH, SHIN, 1), this.footF, 10, 1)

    // Robe: shoulders to a skirt that sways with the step.
    const sway = Math.sin(this.phase) * 3
    const robe = [
      X([shoulder[0] - 12, shoulder[1]]), X([shoulder[0] + 12, shoulder[1]]),
      X([hip[0] + 19 + sway, hip[1] + 18]), X([hip[0] - 21 + sway, hip[1] + 18]),
    ].flat()
    g.poly(robe).fill({ color: ink, alpha: alpha * 0.93 })
    // Sash, head, headband and its trailing ribbon.
    const [sx0, sy0] = X([hip[0] - 15, hip[1] - 10]), [sx1] = X([hip[0] + 15, hip[1] - 10])
    g.rect(Math.min(sx0, sx1), sy0, Math.abs(sx1 - sx0), 7).fill({ color: sash, alpha })
    const [hx, hy] = X(head)
    g.circle(hx, hy, 15).fill({ color: ink, alpha })
    g.rect(hx - 15, hy - 6, 30, 5).fill({ color: sash, alpha })
    const tail = Math.sin(this.time * 7) * 4
    g.moveTo(hx - 13 * dir, hy - 4).quadraticCurveTo(hx - 26 * dir, hy - 2 + tail, hx - 38 * dir, hy + 4 - tail)
      .stroke({ width: 3, color: sash, alpha, cap: 'round' })

    limb(shoulder, ik(shoulder, this.handF, UPPER, FORE, -1), this.handF, 8.5, 1)
  }
}
