/**
 * Technique VFX v2. Every technique plays five beats, and the archetype (skills.json `vfx`) decides the look:
 *
 *   anticipation  seal circle under the caster's feet (sigil), hands glow    → ArenaRenderer on `cast`
 *   release       muzzle flash and a short burst in the archetype's style      → muzzle()
 *   travel        the archetype's shape, drawn every frame                     → travel() / beam()
 *   impact        archetype burst plus a ground decal                          → impact()
 *   aftermath     lingering embers / dust / droplets; decals fade over 4 s      → update()
 *
 * Pure drawing: the renderer owns the layers and the particle pool and hands them in.
 * Flashing is capped: bolt shapes re-roll at 15 Hz but never flash the screen.
 */
import type { Graphics } from 'pixi.js'
import type { Archetype } from '../../shared/skills'

export type Emit = (
  x: number, y: number, vx: number, vy: number, color: number, life: number, s0: number, s1: number,
  drag?: number, streak?: boolean, a0?: number,
) => void

type TimedKind = 'sigil' | 'flash' | 'ring' | 'ripple' | 'slash' | 'spike' | 'zap' | 'bolt-beam' | 'water-beam' | 'beam' | 'rays' | 'log'

interface Timed {
  kind: TimedKind
  x: number
  y: number
  /** Beams: the far end. */
  x1: number
  color: number
  age: number
  max: number
  dir: number
  size: number
  seed: number
}

type DecalKind = 'scorch' | 'crack' | 'puddle' | 'ink'

interface Decal {
  kind: DecalKind
  x: number
  y: number
  color: number
  age: number
  size: number
  seed: number
}

const DECAL_S = 4
const MAX_DECALS = 24
const WHITE = 0xffffff
const ASH = 0x5b6270
const STONE = 0x9a8a72

/** Stable pseudo-random in [0, 1) from a number, so a shot's jagged shape is the same between redraws. */
export const hash = (n: number) => {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453
  return x - Math.floor(x)
}

/** A jagged line from a to b: segment points pushed sideways by up to `spread`. */
function jagged(g: Graphics, x0: number, y0: number, x1: number, y1: number, seed: number, spread: number, segs: number) {
  const dx = x1 - x0, dy = y1 - y0
  const len = Math.hypot(dx, dy) || 1
  const nx = -dy / len, ny = dx / len
  g.moveTo(x0, y0)
  for (let i = 1; i < segs; i++) {
    const k = i / segs
    const o = (hash(seed + i * 3.1) - 0.5) * spread * 2
    g.lineTo(x0 + dx * k + nx * o, y0 + dy * k + ny * o)
  }
  g.lineTo(x1, y1)
}

const ease = (k: number) => 1 - (1 - k) * (1 - k)

export class Vfx {
  private timed: Timed[] = []
  private decals: Decal[] = []
  private seed = 1

  private readonly emit: Emit
  private readonly reducedMotion: boolean

  constructor(emit: Emit, reducedMotion: boolean) {
    this.emit = emit
    this.reducedMotion = reducedMotion
  }

  add(kind: TimedKind, x: number, y: number, color: number, max: number, o: { dir?: number; size?: number; x1?: number } = {}) {
    this.timed.push({ kind, x, y, x1: o.x1 ?? x, color, age: 0, max, dir: o.dir ?? 1, size: o.size ?? 1, seed: this.seed++ })
  }

  decal(kind: DecalKind, x: number, y: number, color: number, size = 1) {
    this.decals.push({ kind, x, y, color, age: 0, size, seed: this.seed++ })
    if (this.decals.length > MAX_DECALS) this.decals.shift()
  }

  /** Beat 2: the shot leaves the hand. */
  muzzle(arch: Archetype, x: number, y: number, dir: number, color: number, ultimate: boolean) {
    const k = ultimate ? 1.8 : 1
    if (!this.reducedMotion) this.add('flash', x, y, color, 0.1, { size: 26 * k })
    this.add('ring', x, y, color, 0.25, { size: 22 * k })
    const e = this.emit
    switch (arch) {
      case 'flame':
        for (let i = 0; i < 14 * k; i++) e(x, y, dir * (120 + Math.random() * 260), (Math.random() - 0.7) * 220, i % 2 ? color : 0xffd27a, 0.45, 0.6, 0, 2.4)
        break
      case 'bolt':
        this.add('zap', x, y, color, 0.18, { dir, size: 50 * k })
        break
      case 'rock':
        for (let i = 0; i < 12 * k; i++) e(x, y + 20, (Math.random() - 0.5) * 260, -80 - Math.random() * 160, STONE, 0.6, 0.45, 0.2, 1.5)
        break
      case 'water':
        for (let i = 0; i < 12 * k; i++) e(x, y, dir * (80 + Math.random() * 200), (Math.random() - 0.6) * 260, i % 3 ? color : WHITE, 0.5, 0.35, 0.1, 1.5)
        break
      default:
        for (let i = 0; i < 8 * k; i++) e(x, y, dir * (200 + Math.random() * 300), (Math.random() - 0.5) * 120, color, 0.25, 0.4, 0, 3, true, 0.8)
    }
  }

  /** Beat 3: one frame of a shot in flight. `progress` runs 0 → 1 from caster to target. */
  travel(g: Graphics, arch: Archetype, x: number, y: number, dir: number, size: number, color: number, t: number, ultimate: boolean, id: number, groundY: number) {
    const e = this.emit
    switch (arch) {
      case 'needle': {
        const len = size * 5
        g.moveTo(x - dir * len, y).lineTo(x, y).stroke({ width: Math.max(3, size * 0.5), color, alpha: 0.9, cap: 'round' })
        g.moveTo(x - dir * len * 0.5, y).lineTo(x + dir * 4, y).stroke({ width: 2, color: WHITE, alpha: 0.95, cap: 'round' })
        break
      }
      case 'ring': {
        // Air pressure rings rolling forward: flattened sideways, like a shockwave seen edge-on.
        for (let i = 0; i < 3; i++) {
          const ph = (t * 6 + i / 3) % 1
          g.ellipse(x - dir * ph * size * 3, y, size * (0.5 + ph * 0.6), size * (1.2 + ph * 1.6)).stroke({ width: 3 * (1 - ph) + 1, color, alpha: 0.9 * (1 - ph) })
        }
        g.circle(x, y, size * 0.6).fill({ color: WHITE, alpha: 0.7 })
        break
      }
      case 'flame': {
        for (let i = 0; i < 5; i++) {
          const r = size * (1.4 - i * 0.22) * (0.85 + Math.random() * 0.3)
          g.circle(x - dir * i * size * 0.35 + (Math.random() - 0.5) * 4, y + (Math.random() - 0.5) * 4, r).fill({ color: i < 2 ? color : 0xffb347, alpha: 0.35 + i * 0.12 })
        }
        g.circle(x, y, size * 0.5).fill({ color: 0xfff1c1, alpha: 0.95 })
        if (ultimate) {
          // Phoenix: two flapping wings around the body.
          const flap = 0.55 + 0.45 * Math.sin(t * 16)
          for (const side of [-1, 1]) {
            g.moveTo(x, y)
              .quadraticCurveTo(x - dir * size * 0.6, y + side * size * 2.8 * flap, x - dir * size * 2.6, y + side * size * 1.4 * flap)
              .quadraticCurveTo(x - dir * size * 1.4, y + side * size * 0.6, x, y)
              .fill({ color, alpha: 0.7 })
          }
          e(x - dir * size, y + (Math.random() - 0.5) * size, -dir * 160, (Math.random() - 0.5) * 80, 0xffd27a, 0.6, 0.6, 0, 1.5, true, 0.7)
        }
        e(x, y, -dir * (40 + Math.random() * 80), -60 - Math.random() * 120, Math.random() < 0.5 ? color : 0xffd27a, 0.5, 0.3, 0, 1.2)
        break
      }
      case 'lance': {
        const tail = size * 7
        g.moveTo(x + dir * size * 1.6, y).lineTo(x - dir * tail, y - size * 0.45).lineTo(x - dir * tail, y + size * 0.45).closePath().fill({ color, alpha: 0.9 })
        g.moveTo(x + dir * size * 1.2, y).lineTo(x - dir * tail * 0.7, y).stroke({ width: 2.5, color: WHITE, alpha: 0.9 })
        e(x - dir * tail * Math.random(), y + (Math.random() - 0.5) * size * 3, -dir * 600, 0, WHITE, 0.15, 0.5, 0, 0, true, 0.5)
        break
      }
      case 'crescent': {
        // A spinning crescent: outer arc minus a smaller offset arc, as a filled polygon.
        const a0 = t * 22 * dir + id
        const r = size * 1.9
        const pts: number[] = []
        for (let i = 0; i <= 12; i++) {
          const a = a0 + (i / 12) * Math.PI * 1.15
          pts.push(x + Math.cos(a) * r, y + Math.sin(a) * r * 0.6)
        }
        for (let i = 12; i >= 0; i--) {
          const a = a0 + 0.25 + (i / 12) * Math.PI * 0.85
          pts.push(x + Math.cos(a) * r * 0.62 + Math.cos(a0 + 1.6) * r * 0.2, y + Math.sin(a) * r * 0.6 * 0.62)
        }
        g.poly(pts).fill({ color, alpha: 0.85 })
        e(x, y + (Math.random() - 0.5) * size * 2, -dir * 300, 0, WHITE, 0.2, 0.4, 0, 1, true, 0.4)
        break
      }
      case 'bolt': {
        const seed = id * 31 + Math.floor(t * 15) // re-roll at 15 Hz: crackles without strobing
        g.circle(x, y, size * 0.9).fill({ color, alpha: 0.6 })
        for (let i = 0; i < 4; i++) {
          const a = hash(seed + i) * Math.PI * 2
          jagged(g, x, y, x + Math.cos(a) * size * 2.6, y + Math.sin(a) * size * 2.6, seed + i * 9, size * 0.5, 4)
        }
        g.stroke({ width: 2, color: WHITE, alpha: 0.95 })
        break
      }
      case 'rock': {
        // Irregular boulder, fixed per shot, rotating as it flies.
        const r = size * 1.4
        const rot = t * 8 * dir
        const pts: number[] = []
        for (let i = 0; i < 8; i++) {
          const a = rot + (i / 8) * Math.PI * 2
          const rr = r * (0.75 + hash(id * 13 + i) * 0.4)
          pts.push(x + Math.cos(a) * rr, y + Math.sin(a) * rr)
        }
        g.poly(pts).fill({ color: STONE, alpha: 1 }).stroke({ width: 3, color, alpha: 0.9 })
        g.circle(x - r * 0.25, y - r * 0.3, r * 0.25).fill({ color: WHITE, alpha: 0.15 })
        if (Math.random() < 0.6) e(x - dir * r, y + (Math.random() - 0.5) * r, -dir * 80, 40, ASH, 0.6, 0.5, 0.8, 1)
        break
      }
      case 'spikes': {
        // Stone spikes bursting out of the floor one after another, the oldest sinking back.
        for (let k = 0; k < 5; k++) {
          const sx = x - dir * k * 34
          const h = (58 - k * 11) * (0.85 + hash(Math.floor(sx / 34) + id) * 0.3)
          if (h <= 0) continue
          const w = 14 + (4 - k) * 2
          g.moveTo(sx - w, groundY).lineTo(sx + (hash(sx) - 0.5) * 6, groundY - h).lineTo(sx + w, groundY).closePath().fill({ color: k ? STONE : color, alpha: 1 - k * 0.15 })
        }
        e(x, groundY, -dir * 40, -140 - Math.random() * 100, STONE, 0.5, 0.45, 0, 2)
        break
      }
      case 'water': {
        // Wobbling blob with a bright rim and a trail of droplets.
        const w = Math.sin(t * 20 + id)
        g.ellipse(x, y, size * (1.35 + 0.15 * w), size * (1.05 - 0.12 * w)).fill({ color, alpha: 0.85 })
        g.ellipse(x + dir * size * 0.3, y - size * 0.3, size * 0.45, size * 0.25).fill({ color: WHITE, alpha: 0.7 })
        e(x - dir * size, y + (Math.random() - 0.5) * size, -dir * (60 + Math.random() * 60), 40 + Math.random() * 60, Math.random() < 0.3 ? WHITE : color, 0.45, 0.3, 0.1, 1)
        break
      }
    }
  }

  /** Beams (bolt and water): a jagged lightning lance or a torrent band from x0 to x1. */
  beam(arch: Archetype, x0: number, x1: number, y: number, color: number, ultimate: boolean) {
    const life = ultimate ? 0.7 : 0.35
    this.add(arch === 'water' ? 'water-beam' : arch === 'bolt' ? 'bolt-beam' : 'beam', x0, y, color, life, { x1, size: ultimate ? 1.8 : 1 })
  }

  /** Beat 4: the hit lands. dir points from attacker to target. */
  impact(arch: Archetype, x: number, y: number, groundY: number, dir: number, color: number, heavy: boolean) {
    const e = this.emit
    const k = heavy ? 1.6 : 1
    switch (arch) {
      case 'needle':
        this.add('ring', x, y, color, 0.22, { size: 14 })
        for (let i = 0; i < 8; i++) e(x, y, dir * (100 + Math.random() * 200), (Math.random() - 0.5) * 200, WHITE, 0.25, 0.3, 0, 3, true)
        this.decal('ink', x, groundY, color, 0.5)
        break
      case 'ring':
        this.add('ring', x, y, color, 0.4, { size: 60 * k })
        this.add('ring', x, y, color, 0.3, { size: 36 * k })
        this.decal('ink', x, groundY, color, 0.8)
        break
      case 'flame':
        for (let i = 0; i < 40 * k; i++) e(x + (Math.random() - 0.5) * 40, y + (Math.random() - 0.5) * 40, (Math.random() - 0.5) * 300, -100 - Math.random() * 300, i % 3 ? color : 0xffd27a, 0.5 + Math.random() * 0.6, 0.6, 0, 2)
        // Aftermath: embers drift up for a while.
        for (let i = 0; i < 18; i++) e(x + (Math.random() - 0.5) * 80, groundY - Math.random() * 30, (Math.random() - 0.5) * 40, -30 - Math.random() * 50, 0xffb347, 1.2 + Math.random(), 0.25, 0, 0.3)
        this.decal('scorch', x, groundY, color, k)
        break
      case 'lance':
        // Pierces: the spray comes out the far side.
        for (let i = 0; i < 30 * k; i++) e(x, y, dir * (300 + Math.random() * 500), (Math.random() - 0.5) * 240, i % 2 ? color : WHITE, 0.35, 0.5, 0, 2.5, true)
        this.add('ring', x, y, color, 0.25, { size: 30 })
        this.decal('scorch', x, groundY, color, 0.7)
        break
      case 'crescent':
        this.add('slash', x, y, color, 0.32, { size: 70 * k, dir })
        for (let i = 0; i < 16; i++) e(x, y, dir * (200 + Math.random() * 300), (Math.random() - 0.5) * 300, WHITE, 0.3, 0.45, 0, 2, true, 0.6)
        break
      case 'bolt':
        this.add('zap', x, y, color, 0.28, { dir, size: 90 * k })
        for (let i = 0; i < 20 * k; i++) e(x, y, (Math.random() - 0.5) * 600, (Math.random() - 0.5) * 600, i % 2 ? color : WHITE, 0.2 + Math.random() * 0.2, 0.3, 0, 4, true)
        this.decal('scorch', x, groundY, color, 0.6)
        break
      case 'rock':
        // Debris with weight, then dust that hangs.
        for (let i = 0; i < 26 * k; i++) e(x, y, (Math.random() - 0.5) * 420, -150 - Math.random() * 320, i % 3 ? STONE : color, 0.8 + Math.random() * 0.4, 0.55, 0.3, 0.6)
        for (let i = 0; i < 10; i++) e(x + (Math.random() - 0.5) * 100, groundY - 30, (Math.random() - 0.5) * 120, -50 - Math.random() * 30, ASH, 0.8, 1, 1.5, 1.2, false, 0.18)
        this.add('ring', x, groundY, STONE, 0.4, { size: 70 * k })
        this.decal('crack', x, groundY, color, k)
        break
      case 'spikes':
        this.add('spike', x, groundY, color, 0.55, { size: k, dir })
        for (let i = 0; i < 20; i++) e(x, groundY, (Math.random() - 0.5) * 300, -200 - Math.random() * 300, STONE, 0.7, 0.45, 0.2, 0.8)
        this.decal('crack', x, groundY, color, 1.2)
        break
      case 'water':
        for (let i = 0; i < 34 * k; i++) e(x, y, (Math.random() - 0.5) * 360 + dir * 80, -120 - Math.random() * 300, i % 3 ? color : WHITE, 0.6 + Math.random() * 0.4, 0.4, 0.15, 0.8)
        this.add('ripple', x, groundY, color, 0.7, { size: 1.2 * k })
        this.decal('puddle', x, groundY, color, k)
        break
    }
  }

  /** Ages everything and draws timed effects (additive layer) and decals (ground layer). */
  update(fx: Graphics, ground: Graphics, dt: number, groundY: number) {
    fx.clear()
    ground.clear()
    for (const d of this.decals) {
      d.age += dt
      const a = Math.max(0, 1 - d.age / DECAL_S)
      if (a <= 0) continue
      this.drawDecal(ground, d, a)
    }
    this.decals = this.decals.filter((d) => d.age < DECAL_S)
    for (const t of this.timed) {
      t.age += dt
      const k = Math.min(1, t.age / t.max)
      this.drawTimed(fx, t, k, groundY)
    }
    this.timed = this.timed.filter((t) => t.age < t.max)
  }

  private drawDecal(g: Graphics, d: Decal, a: number) {
    const s = d.size
    switch (d.kind) {
      case 'scorch':
        g.ellipse(d.x, d.y + 3, 46 * s, 7 * s).fill({ color: 0x0b0e15, alpha: 0.55 * a })
        g.ellipse(d.x, d.y + 3, 24 * s, 4 * s).fill({ color: d.color, alpha: 0.25 * a })
        break
      case 'crack':
        for (let i = 0; i < 5; i++) {
          const side = i % 2 ? 1 : -1
          jagged(g, d.x, d.y + 1, d.x + side * (30 + hash(d.seed + i) * 50) * s, d.y + 2 + hash(d.seed * 3 + i) * 6, d.seed + i, 4, 4)
        }
        g.stroke({ width: 2, color: 0x0b0e15, alpha: 0.7 * a })
        break
      case 'puddle':
        g.ellipse(d.x, d.y + 3, 52 * s, 6 * s).fill({ color: d.color, alpha: 0.3 * a })
        g.ellipse(d.x - 10, d.y + 2, 18 * s, 2 * s).fill({ color: WHITE, alpha: 0.18 * a })
        break
      case 'ink':
        g.ellipse(d.x, d.y + 3, 22 * s, 4 * s).fill({ color: 0x0b0e15, alpha: 0.45 * a })
        break
    }
  }

  private drawTimed(g: Graphics, t: Timed, k: number, groundY: number) {
    const fade = 1 - k
    switch (t.kind) {
      case 'sigil': {
        // Seal circle on the floor: two rings, rotating ticks, scaling in fast and fading out.
        const r = 64 * ease(Math.min(1, k * 4))
        const a = fade * 0.9
        g.ellipse(t.x, t.y, r, r * 0.22).stroke({ width: 3, color: t.color, alpha: a })
        g.ellipse(t.x, t.y, r * 0.72, r * 0.16).stroke({ width: 1.5, color: t.color, alpha: a })
        for (let i = 0; i < 12; i++) {
          const ang = (i / 12) * Math.PI * 2 + t.age * 2.5
          const cx = Math.cos(ang), cy = Math.sin(ang) * 0.22
          g.moveTo(t.x + cx * r * 0.74, t.y + cy * r * 0.74).lineTo(t.x + cx * r * 0.96, t.y + cy * r * 0.96)
        }
        g.stroke({ width: 2, color: t.color, alpha: a })
        // Light rising off the circle.
        g.rect(t.x - r * 0.7, t.y - 140 * fade, r * 1.4, 140 * fade).fill({ color: t.color, alpha: 0.06 * fade })
        break
      }
      case 'flash':
        g.circle(t.x, t.y, t.size * (0.6 + k)).fill({ color: t.color, alpha: 0.55 * fade })
        break
      case 'ring':
        g.circle(t.x, t.y, t.size * (0.3 + ease(k) * 1.2)).stroke({ width: 5 * fade + 1, color: t.color, alpha: fade })
        break
      case 'ripple':
        for (let i = 0; i < 3; i++) {
          const kk = Math.max(0, k - i * 0.15)
          g.ellipse(t.x, t.y + 2, 90 * t.size * ease(kk), 12 * t.size * ease(kk)).stroke({ width: 2, color: t.color, alpha: (1 - kk) * 0.8 })
        }
        break
      case 'slash': {
        // An X cut that draws in, then thins out.
        const s = t.size * Math.min(1, k * 5)
        const w = 8 * fade + 1
        g.moveTo(t.x - s, t.y - s).lineTo(t.x + s, t.y + s).stroke({ width: w, color: t.color, alpha: fade, cap: 'round' })
        g.moveTo(t.x - s, t.y + s).lineTo(t.x + s, t.y - s).stroke({ width: w, color: t.color, alpha: fade, cap: 'round' })
        g.moveTo(t.x - s * 0.8, t.y - s * 0.8).lineTo(t.x + s * 0.8, t.y + s * 0.8).stroke({ width: w * 0.35, color: WHITE, alpha: fade })
        break
      }
      case 'spike': {
        // One big spike that erupts under the target and sinks back.
        const h = 150 * t.size * Math.sin(Math.min(1, k * 1.3) * Math.PI)
        if (h > 0) g.moveTo(t.x - 30 * t.size, groundY).lineTo(t.x + 4, groundY - h).lineTo(t.x + 30 * t.size, groundY).closePath().fill({ color: STONE, alpha: 1 }).stroke({ width: 3, color: t.color, alpha: 0.9 })
        break
      }
      case 'zap': {
        const seed = t.seed * 17 + Math.floor(t.age * 15)
        for (let i = 0; i < 5; i++) {
          const a = hash(seed + i) * Math.PI * 2
          jagged(g, t.x, t.y, t.x + Math.cos(a) * t.size, t.y + Math.sin(a) * t.size, seed + i * 5, t.size * 0.18, 5)
        }
        g.stroke({ width: 3 * fade + 1, color: t.color, alpha: fade })
        break
      }
      case 'bolt-beam': {
        const seed = t.seed * 7 + Math.floor(t.age * 15)
        const a = Math.min(1, fade * 1.6)
        jagged(g, t.x, t.y, t.x1, t.y, seed, 26 * t.size, 14)
        g.stroke({ width: 10 * t.size * a + 2, color: t.color, alpha: a * 0.6 })
        jagged(g, t.x, t.y, t.x1, t.y, seed, 26 * t.size, 14)
        g.stroke({ width: 3, color: WHITE, alpha: a })
        // Two side branches.
        for (let i = 0; i < 2; i++) {
          const bx = t.x + (t.x1 - t.x) * (0.3 + hash(seed + i) * 0.5)
          jagged(g, bx, t.y, bx + (t.x1 - t.x) * 0.12, t.y + (hash(seed + i * 9) - 0.5) * 120, seed + i * 13, 10, 5)
          g.stroke({ width: 2, color: t.color, alpha: a * 0.8 })
        }
        break
      }
      case 'water-beam': {
        const a = Math.min(1, fade * 1.6)
        const w = 30 * t.size * a + 4
        const steps = 18
        g.moveTo(t.x, t.y)
        for (let i = 1; i <= steps; i++) {
          const x = t.x + ((t.x1 - t.x) * i) / steps
          g.lineTo(x, t.y + Math.sin(i * 1.3 + t.age * 30) * 6 * t.size)
        }
        g.stroke({ width: w, color: t.color, alpha: a * 0.85 })
        g.moveTo(t.x, t.y - w * 0.2).lineTo(t.x1, t.y - w * 0.2).stroke({ width: 2, color: WHITE, alpha: a * 0.7 })
        break
      }
      case 'beam': {
        const a = Math.min(1, fade * 2.2)
        g.moveTo(t.x, t.y).lineTo(t.x1, t.y).stroke({ width: 26 * a + 4, color: t.color, alpha: a })
        g.moveTo(t.x, t.y).lineTo(t.x1, t.y).stroke({ width: 6 * a + 1, color: WHITE, alpha: a })
        break
      }
      case 'rays': {
        // Godrays fanning up from the caster during an ultimate's cut-in.
        for (let i = 0; i < 9; i++) {
          const ang = -Math.PI / 2 + (i - 4) * 0.22 + Math.sin(t.age * 2 + i) * 0.03
          const len = 520 * ease(Math.min(1, k * 3))
          const w = 18 + (i % 3) * 10
          const ex = t.x + Math.cos(ang) * len, ey = t.y + Math.sin(ang) * len
          g.moveTo(t.x, t.y).lineTo(ex - w, ey).lineTo(ex + w, ey).closePath().fill({ color: t.color, alpha: 0.12 * fade })
        }
        break
      }
      case 'log': {
        // Substitution: a log tumbling where the fighter stood, then a puff of smoke.
        const rot = k * 1.4 * t.dir
        const c = Math.cos(rot), s = Math.sin(rot)
        const pt = (lx: number, ly: number): [number, number] => [t.x + lx * c - ly * s, t.y - 50 + lx * s + ly * c]
        const corners = [pt(-14, -50), pt(14, -50), pt(14, 50), pt(-14, 50)].flat()
        g.poly(corners).fill({ color: 0x7a5a3a, alpha: fade }).stroke({ width: 2, color: 0x3d2a1a, alpha: fade })
        break
      }
    }
  }
}
