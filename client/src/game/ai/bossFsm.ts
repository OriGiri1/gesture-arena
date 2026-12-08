/**
 * The Ink Oni: a PvE opponent that plays by the same rules as a player (chakra, cooldowns,
 * silence) through the sim's cast/setHold API.
 *
 *   idle ──(wait)──► telegraph ──(seals shown one by one)──► attack ──► recover (exposed ×1.5) ──► idle
 *
 * Phases by HP: >66% first nature only, ≤66% adds the second nature, ≤33% weaves faster and may
 * use its ultimate. Higher difficulty counter-picks natures, waits less and guards on reaction.
 *
 * Movement: it walks to stay inside every technique's range, jumps ground waves and dashes through
 * shots on reaction, and dashes in on a player who is gathering chakra.
 */
import { canCast, cast, dash, has, jump, msToReach, setHold, setMove, other, techById, type Battle, type Slot } from '../sim/combat'
import { skills, type NatureId, type SealId, type Technique } from '../../shared/skills'

export type Difficulty = 'easy' | 'normal' | 'hard'

interface Tuning {
  idleMs: [number, number]
  telegraphMs: number
  telegraphMsLate: number
  recoverMs: number
  guardChance: number
  jumpChance: number
  dashChance: number
}

const TUNING: Record<Difficulty, Tuning> = {
  easy: { idleMs: [1400, 2200], telegraphMs: 1100, telegraphMsLate: 800, recoverMs: 1300, guardChance: 0, jumpChance: 0.2, dashChance: 0 },
  normal: { idleMs: [900, 1500], telegraphMs: 800, telegraphMsLate: 500, recoverMs: 1000, guardChance: 0.35, jumpChance: 0.5, dashChance: 0.15 },
  hard: { idleMs: [500, 1000], telegraphMs: 650, telegraphMsLate: 400, recoverMs: 800, guardChance: 0.7, jumpChance: 0.85, dashChance: 0.3 },
}

/** Small deterministic PRNG so fights and tests are reproducible from a seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Inside this gap every ranged technique reaches (the shortest range is 1250); closer than the
// low end it backs off, so it isn't sitting in point-blank range.
const GAP_FAR = 1100
const GAP_NEAR = 500
const DEFENSIVE = new Set(['full_block_burn', 'wall_destroy', 'wall_absorb', 'decoy', 'invulnerable'])
const COUNTER = new Map(skills.natures.map((n) => [n.beats, n.id])) // nature → the nature that beats it

/** Picks the boss's two natures. Hard counters both of the player's; normal counters one. */
export function bossNatures(player: readonly NatureId[], difficulty: Difficulty, rand: () => number): NatureId[] {
  const all = skills.natures.map((n) => n.id)
  const counters = player.map((n) => COUNTER.get(n)!).filter((n, i, a) => a.indexOf(n) === i)
  const rest = all.filter((n) => !counters.includes(n) && !player.includes(n))
  const pick = (from: NatureId[]) => from[Math.floor(rand() * from.length)]
  if (difficulty === 'hard' && counters.length >= 2) return counters.slice(0, 2)
  if (difficulty === 'easy') {
    const a = pick(rest.length ? rest : all)
    return [a, pick(all.filter((n) => n !== a))]
  }
  const a = counters[0]
  return [a, pick(all.filter((n) => n !== a))]
}

export interface Telegraph {
  tech: Technique
  start: number
  duration: number
  /** Seals revealed so far, for the boss's stamp strip. */
  shown: SealId[]
}

export class InkOni {
  readonly slot: Slot
  readonly difficulty: Difficulty
  state: 'idle' | 'telegraph' | 'recover' = 'idle'
  telegraph: Telegraph | null = null
  private until = 0
  private guardUntil = 0
  private lastRolled = -1
  private readonly rand: () => number
  private readonly tune: Tuning

  constructor(slot: Slot, difficulty: Difficulty, seed = 1) {
    this.slot = slot
    this.difficulty = difficulty
    this.rand = mulberry32(seed)
    this.tune = TUNING[difficulty]
    this.until = this.tune.idleMs[0]
  }

  static phaseOf(hp: number): 1 | 2 | 3 {
    return hp > 66 ? 1 : hp > 33 ? 2 : 3
  }

  /** Call once per sim step, before step(). */
  update(b: Battle): void {
    if (b.winner !== null) return
    const me = b.fighters[this.slot]
    const t = b.t
    this.react(b)
    this.walk(b)

    if (has(me, 'stun', t) || has(me, 'silence', t)) {
      // Interrupted mid-telegraph: the weave is lost, like a player's fizzle.
      if (this.state === 'telegraph') this.toIdle(t)
      return
    }

    if (this.state === 'telegraph' && this.telegraph) {
      const tg = this.telegraph
      const per = tg.duration / tg.tech.seals.length
      const count = Math.min(tg.tech.seals.length, Math.floor((t - tg.start) / per) + 1)
      if (count !== tg.shown.length) tg.shown = tg.tech.seals.slice(0, count)
      if (t >= tg.start + tg.duration) {
        const ok = canCast(b, this.slot, tg.tech.id) === null
        if (ok) {
          cast(b, this.slot, tg.tech.id)
          me.statuses.set('exposed', t + this.tune.recoverMs)
          b.events.push({ type: 'status', slot: this.slot, status: 'exposed', until: t + this.tune.recoverMs, t })
          this.state = 'recover'
          this.until = t + this.tune.recoverMs
        } else {
          this.toIdle(t)
        }
        this.telegraph = null
      }
      return
    }

    if (t < this.until) return
    if (this.state === 'recover') {
      this.toIdle(t)
      return
    }
    const tech = this.choose(b)
    if (!tech) {
      this.until = t + 300
      return
    }
    const phase = InkOni.phaseOf(me.hp)
    const duration = phase === 3 ? this.tune.telegraphMsLate : this.tune.telegraphMs
    this.telegraph = { tech, start: t, duration, shown: [] }
    this.state = 'telegraph'
  }

  private toIdle(t: number) {
    this.state = 'idle'
    this.telegraph = null
    const [lo, hi] = this.tune.idleMs
    this.until = t + lo + this.rand() * (hi - lo)
  }

  /** Keep the gap inside [GAP_NEAR, GAP_FAR]; dash in on a player who is gathering chakra. */
  private walk(b: Battle) {
    const me = b.fighters[this.slot]
    const foe = b.fighters[other(this.slot)]
    const gap = Math.abs(foe.x - me.x)
    setMove(b, this.slot, gap > GAP_FAR ? 1 : gap < GAP_NEAR ? -1 : 0)
    if (foe.holds.has('charge') && gap > 600 && this.difficulty === 'hard') dash(b, this.slot, 1)
  }

  /** On a shot about to land: jump a ground wave, else guard or dash through. Drop guard after. */
  private react(b: Battle) {
    const me = b.fighters[this.slot]
    const t = b.t
    if (me.holds.has('guard')) {
      if (t >= this.guardUntil) setHold(b, this.slot, 'guard', false)
      return
    }
    if (this.state === 'telegraph') return
    const incoming = b.shots.find((s) => {
      if (s.owner !== other(this.slot) || !s.launched || s.tech.delivery === 'beam') return false
      const msLeft = msToReach(b, s, t)
      return msLeft > 0 && msLeft < 120
    })
    // One roll per shot: mark by id so a 60 Hz loop doesn't re-roll every frame.
    if (!incoming || incoming.id === this.lastRolled) return
    this.lastRolled = incoming.id
    if (incoming.tech.delivery === 'ground') {
      if (this.rand() < this.tune.jumpChance) jump(b, this.slot)
      return
    }
    if (this.rand() < this.tune.guardChance && setHold(b, this.slot, 'guard', true) === null) this.guardUntil = t + 400
    else if (this.rand() < this.tune.dashChance) dash(b, this.slot, 1)
  }
  private choose(b: Battle): Technique | null {
    const me = b.fighters[this.slot]
    const foe = b.fighters[other(this.slot)]
    const phase = InkOni.phaseOf(me.hp)
    const natures = phase === 1 ? me.natures.slice(0, 1) : me.natures
    // Barriers only pay off against something already coming; raising one into empty air wastes chakra.
    const threat = b.shots.some((s) => s.owner !== this.slot && s.speed !== Infinity)
    const options: { tech: Technique; w: number }[] = []
    for (const id of me.techniques) {
      const tech = techById(id)!
      if (tech.delivery === 'hold' || canCast(b, this.slot, id) !== null) continue
      if (tech.set !== 'basic' && tech.set !== 'universal' && !natures.includes(tech.set as NatureId)) continue
      if (tech.ultimate && phase < 3) continue
      let w = tech.delivery === 'self' || tech.delivery === 'debuff' ? 0.6 : 1
      if (tech.ultimate) w = 4
      if (foe.holds.has('guard') && (tech.guardPierceMultiplier || tech.ignoresGuard)) w += 3
      if (foe.holds.has('charge') && tech.effect?.type === 'silence') w += 3
      if (tech.id === 'healing_spring' && me.hp > 60) w = 0
      if (tech.effect && DEFENSIVE.has(tech.effect.type)) w = threat ? 2.5 : 0.1
      options.push({ tech, w })
    }
    const total = options.reduce((s, o) => s + o.w, 0)
    if (total <= 0) return null
    let r = this.rand() * total
    for (const o of options) if ((r -= o.w) <= 0) return o.tech
    return options[options.length - 1].tech
  }
}
