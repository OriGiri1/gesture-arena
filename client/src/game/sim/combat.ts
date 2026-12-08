/**
 * Deterministic combat simulation. Pure data in, pure data out: the renderer reads it, the boss
 * AI drives it through the same cast/setHold API a player uses, and shared/combat-vectors.json pins
 * its behaviour so the Phase 3 Python port must agree.
 *
 * Arena model: fighters walk, dash and jump along a 1600 px floor, p1 always left of p2. A shot leaves
 * from where its caster stands at release and hits when it crosses the target's current x; beams arrive
 * at launch, ground waves can't collide mid-air and pass under a jumping target. A Style and any Scrolls
 * (PvE) tune movement through Fighter.mods.
 *
 * Hit resolution order (skills.json interactionPriority): invulnerable → barriers → guard/parry.
 * Mid-air collisions are resolved before impacts each tick: nature advantage first, then weight.
 */
import { combineMods, skills, styleById, type Mods, type NatureId, type Style, type StyleId, type Technique } from '../../shared/skills'

export type Slot = 'p1' | 'p2'
export type HoldKind = 'charge' | 'guard'
export type Status =
  | 'silence' | 'stun' | 'tailwind' | 'static' | 'mist' | 'invulnerable' | 'heal'
  | 'exposed' | 'full_block' | 'wall_destroy' | 'wall_absorb' | 'decoy' | 'flinch' | 'midair'
  | 'armor' | 'anchor' | 'substitute'
export type RejectReason = 'unknown_technique' | 'not_in_loadout' | 'silenced' | 'cooldown' | 'chakra' | 'over' | 'airborne'
/** Movement intent relative to the fighter's facing: +1 toward the opponent, −1 away. */
export type MoveDir = -1 | 0 | 1
export type BlockKind = 'none' | 'guard' | 'pierce' | 'wall' | 'decoy' | 'dodge' | 'full_block' | 'substitute'

export interface Fighter {
  slot: Slot
  hp: number
  chakra: number
  natures: NatureId[]
  techniques: ReadonlySet<string>
  cooldowns: Map<string, number>
  statuses: Map<Status, number>
  holds: Set<HoldKind>
  guardSince: number
  wallHp: number
  healPerMs: number
  /** World x in px (0 … ARENA_W). p1 is always left of p2 and faces right. */
  x: number
  move: MoveDir
  dashUntil: number
  /** World direction of the current dash, −1 or +1. */
  dashDir: number
  dashReadyAt: number
  jumpAt: number
  /** Height the current jump started from (a double jump starts in the air). */
  jumpBase: number
  jumpsUsed: number
  style: StyleId | null
  /** What this fighter's dash grants. */
  dashKind: Style['dash']
  mods: Required<Mods>
  /** World x of this fighter's Bedrock Wall while it stands. */
  wallX: number
}

export interface Shot {
  id: number
  owner: Slot
  tech: Technique
  hit: number
  launchAt: number
  /** px per ms; Infinity for beams */
  speed: number
  /** World x the shot left from (the owner's x at launch). */
  x0: number
  weight: number
  nature: NatureId | null
  reflected: boolean
  launched: boolean
  alive: boolean
}

export type SimEvent =
  | { type: 'cast'; slot: Slot; tech: Technique; t: number }
  | { type: 'launch'; shot: Shot; t: number }
  | { type: 'collide'; winner: Shot | null; losers: Shot[]; x: number; t: number }
  | { type: 'hit'; shot: Shot; target: Slot; damage: number; block: BlockKind; t: number }
  | { type: 'parry'; shot: Shot; by: Slot; t: number }
  | { type: 'burn'; slot: Slot; damage: number; t: number }
  | { type: 'status'; slot: Slot; status: Status; until: number; t: number }
  | { type: 'hold'; slot: Slot; kind: HoldKind; active: boolean; t: number }
  | { type: 'interrupt'; slot: Slot; t: number }
  | { type: 'move'; slot: Slot; kind: 'dash' | 'jump' | 'knockback' | 'blink'; t: number }
  | { type: 'expire'; shot: Shot; t: number }
  | { type: 'ko'; winner: Slot | 'draw'; t: number }

export interface Battle {
  t: number
  fighters: Record<Slot, Fighter>
  shots: Shot[]
  nextId: number
  /** Appended by cast/setHold/step; the caller drains it (renderer, audio, network). */
  events: SimEvent[]
  winner: Slot | 'draw' | null
}

/** Spawn gap between the fighters. */
export const LANE = skills.lane.distancePx
export const ARENA = skills.arena
export const ARENA_W = ARENA.widthPx
const SPAWN_X = (ARENA_W - LANE) / 2
const WALL_HALF = 20
/** How long a Phantom dash's afterimage waits to take a projectile. */
const AFTERIMAGE_MS = 1500
export const STEP_MS = 1000 / 60
const MAX_HP = skills.resources.hp
const MAX_CHAKRA = skills.resources.chakra
const REGEN_PER_MS = skills.resources.chakraRegenPerS / 1000
const ADVANTAGE = skills.natureAdvantageMultiplier
const EXPOSED_MULT = 1.5
const NATURE_IDS = new Set<string>(skills.natures.map((n) => n.id))
const BEATS = new Map(skills.natures.map((n) => [n.id, n.beats]))
const TECH = new Map(skills.techniques.map((t) => [t.id, t]))
const HOLD_TECH: Record<HoldKind, Technique> = { charge: TECH.get('gather_chakra')!, guard: TECH.get('wing_guard')! }
const TAILWIND = TECH.get('tailwind')!.effect!.amount!
const STATIC_DELAY = TECH.get('static_field')!.effect!.amount!

export const other = (s: Slot): Slot => (s === 'p1' ? 'p2' : 'p1')
/** World direction toward the opponent. Fighters never cross, so it's fixed per slot. */
export const facing = (s: Slot): 1 | -1 => (s === 'p1' ? 1 : -1)
export const techById = (id: string) => TECH.get(id)
const natureOf = (t: Technique): NatureId | null => (NATURE_IDS.has(t.set) ? (t.set as NatureId) : null)
const beats = (a: NatureId | null, b: NatureId | null) => a !== null && b !== null && BEATS.get(a) === b

export function has(f: Fighter, s: Status, t: number): boolean {
  return (f.statuses.get(s) ?? -Infinity) > t
}

function newFighter(slot: Slot, natures: NatureId[], style: StyleId | null, scrolls: readonly string[]): Fighter {
  const sets = new Set<string>(['basic', 'universal', ...natures, ...(style ? [style] : [])])
  return {
    slot,
    hp: MAX_HP,
    chakra: MAX_CHAKRA,
    natures,
    techniques: new Set(skills.techniques.filter((t) => sets.has(t.set)).map((t) => t.id)),
    cooldowns: new Map(),
    statuses: new Map(),
    holds: new Set(),
    guardSince: 0,
    wallHp: 0,
    healPerMs: 0,
    x: slot === 'p1' ? SPAWN_X : SPAWN_X + LANE,
    move: 0,
    dashUntil: -Infinity,
    dashDir: 0,
    dashReadyAt: 0,
    jumpAt: -Infinity,
    jumpBase: 0,
    jumpsUsed: 0,
    wallX: 0,
    style,
    dashKind: style ? styleById.get(style)!.dash : 'invulnerable',
    mods: combineMods(style, scrolls),
  }
}

/** Height above the ground in px: a parabola over the jump's airtime, eased down from where a double jump began. */
export function heightOf(f: Fighter, t: number): number {
  const p = (t - f.jumpAt) / ARENA.jumpMs
  return p > 0 && p < 1 ? f.jumpBase * (1 - p) + 4 * ARENA.jumpApexPx * p * (1 - p) : 0
}

const canMove = (f: Fighter, t: number) => !has(f, 'stun', t) && !has(f, 'flinch', t)

/** Walking speed in px/ms right now (0 when it can't walk). Also used by the online mirror to extrapolate. */
export function walkSpeed(f: Fighter, t: number): number {
  if (f.move === 0 || !canMove(f, t) || has(f, 'anchor', t)) return 0
  let speed = ((f.move > 0 ? ARENA.walkForwardPxS : ARENA.walkBackPxS) / 1000) * f.mods.walk
  if (has(f, 'tailwind', t)) speed *= ARENA.tailwindWalkMultiplier
  if (has(f, 'static', t)) speed *= ARENA.staticWalkMultiplier
  return speed
}

/** Keeps both fighters inside the arena, at least minGapPx apart, and on their side of any Bedrock Wall. */
function clampPositions(b: Battle) {
  const { p1, p2 } = b.fighters
  const lo = ARENA.wallMarginPx, hi = ARENA_W - ARENA.wallMarginPx
  p1.x = Math.min(Math.max(p1.x, lo), hi - ARENA.minGapPx)
  p2.x = Math.min(Math.max(p2.x, lo + ARENA.minGapPx), hi)
  const overlap = ARENA.minGapPx - (p2.x - p1.x)
  if (overlap > 0) {
    p1.x -= overlap / 2
    p2.x += overlap / 2
    if (p1.x < lo) { p2.x += lo - p1.x; p1.x = lo }
    if (p2.x > hi) { p1.x -= p2.x - hi; p2.x = hi }
  }
  if (has(p1, 'wall_absorb', b.t)) {
    p1.x = Math.min(p1.x, p1.wallX - WALL_HALF)
    p2.x = Math.max(p2.x, p1.wallX + WALL_HALF)
  }
  if (has(p2, 'wall_absorb', b.t)) {
    p2.x = Math.max(p2.x, p2.wallX + WALL_HALF)
    p1.x = Math.min(p1.x, p2.wallX - WALL_HALF)
  }
}

/** Walk intent; held until changed. */
export function setMove(b: Battle, slot: Slot, dir: MoveDir): RejectReason | null {
  if (b.winner !== null) return 'over'
  b.fighters[slot].move = dir
  return null
}

/** A short burst along the floor with brief invulnerability. dir is relative: +1 toward the opponent. */
export function dash(b: Battle, slot: Slot, dir: -1 | 1): RejectReason | null {
  const f = b.fighters[slot]
  const t = b.t
  if (b.winner !== null) return 'over'
  if (!canMove(f, t)) return 'silenced'
  if (f.dashReadyAt > t) return 'cooldown'
  f.dashDir = dir * facing(slot)
  f.dashUntil = t + ARENA.dashMs
  f.dashReadyAt = t + ARENA.dashCooldownMs
  if (f.dashKind === 'armor') setStatus(b, f, 'armor', f.dashUntil)
  else setStatus(b, f, 'invulnerable', Math.max(f.statuses.get('invulnerable') ?? 0, t + ARENA.dashInvulnMs + f.mods.dashInvulnMs))
  if (f.dashKind === 'afterimage') setStatus(b, f, 'decoy', Math.max(f.statuses.get('decoy') ?? 0, t + AFTERIMAGE_MS))
  b.events.push({ type: 'move', slot, kind: 'dash', t })
  return null
}

/** Airborne for jumpMs: ground waves pass underneath. Drops guard and charge. More jumps in the air if mods allow. */
export function jump(b: Battle, slot: Slot): RejectReason | null {
  const f = b.fighters[slot]
  const t = b.t
  if (b.winner !== null) return 'over'
  if (!canMove(f, t)) return 'silenced'
  const airborne = has(f, 'midair', t)
  if (airborne && f.jumpsUsed >= f.mods.jumps) return 'airborne'
  f.jumpBase = heightOf(f, t)
  f.jumpsUsed = airborne ? f.jumpsUsed + 1 : 1
  f.jumpAt = t
  setStatus(b, f, 'midair', t + ARENA.jumpMs)
  dropHold(b, f, 'guard')
  dropHold(b, f, 'charge')
  b.events.push({ type: 'move', slot, kind: 'jump', t })
  return null
}

/** Integrates walking and dashing over the dt ms ending at b.t. The online mirror uses it to extrapolate between ticks. */
export function moveFighters(b: Battle, dt: number) {
  const t = b.t
  for (const f of [b.fighters.p1, b.fighters.p2]) {
    // The dash covers exactly dashPx: only the part of this step inside the dash window moves.
    const dashFrom = Math.max(t - dt, f.dashUntil - ARENA.dashMs)
    const dashTo = Math.min(t, f.dashUntil)
    if (dashTo > dashFrom) f.x += ((f.dashDir * ARENA.dashPx) / ARENA.dashMs) * (dashTo - dashFrom)
    else f.x += f.move * facing(f.slot) * walkSpeed(f, t) * dt
  }
  clampPositions(b)
}

export interface LoadoutExtras {
  styles?: Partial<Record<Slot, StyleId | null>>
  /** PvE only: Scroll ids per fighter. */
  scrolls?: Partial<Record<Slot, readonly string[]>>
}

export function createBattle(p1: NatureId[], p2: NatureId[], extras: LoadoutExtras = {}): Battle {
  const f = (s: Slot, n: NatureId[]) => newFighter(s, n, extras.styles?.[s] ?? null, extras.scrolls?.[s] ?? [])
  return { t: 0, fighters: { p1: f('p1', p1), p2: f('p2', p2) }, shots: [], nextId: 1, events: [], winner: null }
}

function setStatus(b: Battle, f: Fighter, status: Status, until: number) {
  f.statuses.set(status, until)
  b.events.push({ type: 'status', slot: f.slot, status, until, t: b.t })
}

function dropHold(b: Battle, f: Fighter, kind: HoldKind) {
  if (!f.holds.delete(kind)) return
  const tech = HOLD_TECH[kind]
  if (tech.cooldownMs) f.cooldowns.set(tech.id, b.t + tech.cooldownMs)
  b.events.push({ type: 'hold', slot: f.slot, kind, active: false, t: b.t })
}

/** Why `slot` can't cast `techId` right now, or null if it can. Does not change state. */
export function canCast(b: Battle, slot: Slot, techId: string): RejectReason | null {
  const f = b.fighters[slot]
  const tech = TECH.get(techId)
  if (b.winner !== null) return 'over'
  if (!tech || tech.delivery === 'hold') return 'unknown_technique'
  if (!f.techniques.has(techId)) return 'not_in_loadout'
  if (has(f, 'silence', b.t) || has(f, 'stun', b.t)) return 'silenced'
  if ((f.cooldowns.get(techId) ?? 0) > b.t) return 'cooldown'
  if (f.chakra < tech.chakra) return 'chakra'
  return null
}

export function cast(b: Battle, slot: Slot, techId: string): RejectReason | null {
  const reason = canCast(b, slot, techId)
  if (reason) return reason
  const f = b.fighters[slot]
  const tech = TECH.get(techId)!
  const t = b.t
  f.chakra -= tech.chakra
  f.cooldowns.set(techId, t + tech.cooldownMs * (has(f, 'tailwind', t) ? 0.7 : 1))
  b.events.push({ type: 'cast', slot, tech, t })

  const effect = tech.effect
  switch (tech.delivery) {
    case 'projectile':
    case 'ground':
    case 'beam': {
      const start = t + (tech.telegraphMs ?? 0) + (has(f, 'static', t) ? STATIC_DELAY : 0)
      const speed = tech.delivery === 'beam' ? Infinity : ((tech.speed ?? 1000) * (has(f, 'tailwind', t) ? 1 + TAILWIND : 1)) / 1000
      for (let i = 0; i < (tech.hits ?? 1); i++) {
        b.shots.push({
          id: b.nextId++, owner: slot, tech, hit: i, launchAt: start + i * (tech.hitIntervalMs ?? 0), speed, x0: f.x,
          weight: tech.weight ?? 1, nature: natureOf(tech), reflected: false, launched: false, alive: true,
        })
      }
      break
    }
    case 'self': {
      const until = t + (effect?.durationMs ?? 0)
      switch (effect?.type) {
        case 'invulnerable': setStatus(b, f, 'invulnerable', until); break
        case 'decoy': setStatus(b, f, 'decoy', until); break
        case 'anchor': setStatus(b, f, 'anchor', until); break
        case 'substitute': setStatus(b, f, 'substitute', until); break
        case 'blink': break // pure movement: movePx below
        case 'full_block_burn': setStatus(b, f, 'full_block', until); break
        case 'wall_destroy': setStatus(b, f, 'wall_destroy', until); break
        case 'wall_absorb':
          f.wallHp = effect.amount ?? 0
          f.wallX = f.x + facing(slot) * ARENA.wallOffsetPx
          setStatus(b, f, 'wall_absorb', until)
          clampPositions(b) // a wall rising on the opponent shoves them back
          break
        case 'tailwind': setStatus(b, f, 'tailwind', until); break
        case 'mist': setStatus(b, f, 'mist', until); break
        case 'heal': f.healPerMs = (effect.amount ?? 0) / (effect.durationMs ?? 1); setStatus(b, f, 'heal', until); break
        default: throw new Error(`${tech.id}: unhandled self effect ${effect?.type}`)
      }
      if (effect?.movePx) {
        f.x += facing(slot) * effect.movePx
        clampPositions(b)
        b.events.push({ type: 'move', slot, kind: 'blink', t })
      }
      break
    }
    case 'debuff':
      if (effect?.type !== 'static') throw new Error(`${tech.id}: unhandled debuff ${effect?.type}`)
      setStatus(b, b.fighters[other(slot)], 'static', t + (effect.durationMs ?? 0))
      break
    case 'hold':
      throw new Error('holds go through setHold')
  }
  return null
}

export function setHold(b: Battle, slot: Slot, kind: HoldKind, active: boolean): RejectReason | null {
  const f = b.fighters[slot]
  if (!active) {
    dropHold(b, f, kind)
    return null
  }
  const tech = HOLD_TECH[kind]
  if (b.winner !== null) return 'over'
  if (f.holds.has(kind)) return null
  if (has(f, 'silence', b.t) || has(f, 'stun', b.t)) return 'silenced'
  if ((f.cooldowns.get(tech.id) ?? 0) > b.t) return 'cooldown'
  if (f.chakra < tech.chakra) return 'chakra'
  f.chakra -= tech.chakra
  f.holds.add(kind)
  if (kind === 'guard') f.guardSince = b.t
  b.events.push({ type: 'hold', slot, kind, active: true, t: b.t })
  return null
}

/** Distance travelled from the owner, in px. */
export function travel(s: Shot, t: number): number {
  return s.speed === Infinity ? (t >= s.launchAt ? Infinity : 0) : Math.max(0, (t - s.launchAt) * s.speed)
}

/** World x of a shot. */
export function shotX(s: Shot, t: number): number {
  return s.x0 + facing(s.owner) * Math.min(ARENA_W, travel(s, t))
}

/** ms until a flying shot reaches its target where it stands now (Infinity for beams or shots already past). */
export function msToReach(b: Battle, s: Shot, t: number): number {
  if (s.speed === Infinity) return Infinity
  return (facing(s.owner) * (b.fighters[other(s.owner)].x - shotX(s, t))) / s.speed
}

/** Whether a launched shot has reached the target where it stands now. Beams arrive at once. */
function reached(b: Battle, s: Shot, t: number): boolean {
  return s.speed === Infinity || facing(s.owner) * (shotX(s, t) - b.fighters[other(s.owner)].x) >= 0
}

function collide(b: Battle, a: Shot, c: Shot) {
  let winner: Shot | null
  if (beats(a.nature, c.nature)) winner = a
  else if (beats(c.nature, a.nature)) winner = c
  else winner = a.weight > c.weight ? a : c.weight > a.weight ? c : null
  const losers = winner === null ? [a, c] : [winner === a ? c : a]
  for (const s of losers) s.alive = false
  b.events.push({ type: 'collide', winner, losers, x: shotX(a, b.t), t: b.t })
}

function resolveHit(b: Battle, s: Shot) {
  const t = b.t
  const tech = s.tech
  const target = b.fighters[other(s.owner)]
  const attacker = b.fighters[s.owner]
  const hit = (damage: number, block: BlockKind) => b.events.push({ type: 'hit', shot: s, target: target.slot, damage, block, t })
  s.alive = false

  if (has(target, 'invulnerable', t)) return hit(0, 'dodge')
  if (has(target, 'substitute', t)) {
    // Substitution: a log takes the hit and the caster reappears further back.
    target.statuses.delete('substitute')
    target.x -= facing(target.slot) * (techById('substitution')!.effect!.amount ?? 0)
    clampPositions(b)
    b.events.push({ type: 'move', slot: target.slot, kind: 'blink', t })
    return hit(0, 'substitute')
  }
  if (tech.delivery === 'ground' && has(target, 'midair', t)) return hit(0, 'dodge') // jumped over it
  if (!tech.ignoresBarrier) {
    if (has(target, 'wall_destroy', t) && tech.delivery === 'projectile') return hit(0, 'wall')
    if (has(target, 'full_block', t)) {
      const burn = TECH.get('ash_veil')!.effect!.amount ?? 0
      if (s.hit === 0 && !s.reflected) {
        attacker.hp -= burn
        b.events.push({ type: 'burn', slot: attacker.slot, damage: burn, t })
      }
      return hit(0, 'full_block')
    }
    if (has(target, 'decoy', t) && tech.delivery === 'projectile') {
      target.statuses.delete('decoy')
      return hit(0, 'decoy')
    }
  }

  let damage = tech.damage ?? 0
  let block: BlockKind = 'none'
  if (target.natures.some((n) => beats(s.nature, n))) damage *= ADVANTAGE
  if (has(attacker, 'anchor', t)) damage *= techById('anchor_stance')!.effect!.amount ?? 1
  if (has(target, 'armor', t)) damage *= 0.5
  if (Math.abs(target.x - s.x0) < ARENA.pointBlankPx) damage *= ARENA.pointBlankMultiplier

  if (target.holds.has('guard') && !tech.ignoresGuard) {
    const guard = HOLD_TECH.guard.hold!
    if (tech.guardPierceMultiplier) {
      damage *= tech.guardPierceMultiplier
      block = 'pierce'
    } else if (t - target.guardSince <= guard.parryWindowMs && tech.delivery === 'projectile' && !s.reflected) {
      b.shots.push({ ...s, id: b.nextId++, owner: target.slot, launchAt: t, x0: target.x, reflected: true, launched: true, alive: true })
      b.events.push({ type: 'parry', shot: s, by: target.slot, t })
      return
    } else {
      damage *= 1 - guard.blockRatio
      block = 'guard'
    }
  }
  if (target.holds.has('charge')) damage *= HOLD_TECH.charge.hold!.damageTakenMultiplier
  if (has(target, 'exposed', t)) damage *= EXPOSED_MULT

  if (!tech.ignoresBarrier && has(target, 'wall_absorb', t) && target.wallHp > 0) {
    const absorbed = Math.min(damage, target.wallHp)
    target.wallHp -= absorbed
    damage -= absorbed
    if (target.wallHp <= 0) target.statuses.delete('wall_absorb')
    if (damage === 0) return hit(0, 'wall')
  }

  target.hp -= damage
  if (damage > 0) target.statuses.delete('heal')
  hit(damage, block)

  // Heavy clean hits shove the target back; light multi-hit volleys don't, or a Squall would cross the arena.
  const shove = has(target, 'anchor', t) || has(target, 'armor', t) ? 0 : target.mods.knockback
  if (damage > 0 && block !== 'guard' && s.weight >= ARENA.knockbackMinWeight && shove > 0) {
    target.x += facing(s.owner) * s.weight * ARENA.knockbackPerWeightPx * shove
    clampPositions(b)
    b.events.push({ type: 'move', slot: target.slot, kind: 'knockback', t })
  }

  // Status effects land only on a clean or piercing hit; Guard stops them.
  if (block === 'guard' || !tech.effect) return
  const e = tech.effect
  switch (e.type) {
    case 'silence':
      setStatus(b, target, 'silence', t + (e.durationMs ?? 0))
      dropHold(b, target, 'charge')
      if (tech.interruptsWindup) interruptWindups(b, target.slot)
      break
    case 'flinch':
      setStatus(b, target, 'flinch', t + (e.durationMs ?? 0))
      dropHold(b, target, 'guard')
      dropHold(b, target, 'charge')
      break
    case 'stun':
      setStatus(b, target, 'stun', t + (e.durationMs ?? 0))
      dropHold(b, target, 'guard')
      dropHold(b, target, 'charge')
      break
    case 'drain':
      target.chakra = Math.max(0, target.chakra - (e.amount ?? 0))
      break
  }
}

function interruptWindups(b: Battle, slot: Slot) {
  let any = false
  for (const s of b.shots) {
    if (s.owner === slot && s.alive && !s.launched && s.tech.ultimate) {
      s.alive = false
      any = true
    }
  }
  if (any) b.events.push({ type: 'interrupt', slot, t: b.t })
}

/** Advances the battle by dt ms. */
export function step(b: Battle, dt: number = STEP_MS): void {
  if (b.winner !== null) return
  b.t += dt
  const t = b.t

  for (const f of [b.fighters.p1, b.fighters.p2]) {
    let rate = REGEN_PER_MS + f.mods.regenPerS / 1000
    for (const k of f.holds) rate += HOLD_TECH[k].hold!.chakraPerS / 1000
    f.chakra = Math.min(MAX_CHAKRA, Math.max(0, f.chakra + rate * dt))
    if (f.holds.has('guard') && f.chakra <= 0) dropHold(b, f, 'guard')
    if (has(f, 'heal', t)) f.hp = Math.min(MAX_HP, f.hp + f.healPerMs * dt)
  }

  moveFighters(b, dt)

  for (const s of b.shots) {
    if (s.alive && !s.launched && t >= s.launchAt) {
      s.launched = true
      s.x0 = b.fighters[s.owner].x // shots leave from where the caster stands at release
      b.events.push({ type: 'launch', shot: s, t })
    }
  }

  // Mid-air: only projectiles collide (beams are instant, ground waves pass underneath).
  const flying = b.shots.filter((s) => s.alive && s.launched && s.tech.delivery === 'projectile')
  for (const a of flying) {
    if (a.owner !== 'p1' || !a.alive) continue
    for (const c of flying) {
      if (c.owner !== 'p2' || !c.alive || !a.alive) continue
      if (shotX(a, t) >= shotX(c, t)) collide(b, a, c)
    }
  }

  for (const s of b.shots) {
    if (!s.alive || !s.launched) continue
    const range = s.tech.range ? s.tech.range * b.fighters[s.owner].mods.range : ARENA_W
    if (reached(b, s, t) && Math.abs(b.fighters[other(s.owner)].x - s.x0) <= range) resolveHit(b, s)
    else if (travel(s, t) > range) {
      s.alive = false
      b.events.push({ type: 'expire', shot: s, t })
    }
  }
  b.shots = b.shots.filter((s) => s.alive)

  const { p1, p2 } = b.fighters
  if (p1.hp <= 0 || p2.hp <= 0) {
    b.winner = p1.hp <= 0 && p2.hp <= 0 ? 'draw' : p1.hp <= 0 ? 'p2' : 'p1'
    b.events.push({ type: 'ko', winner: b.winner, t })
  }
}
