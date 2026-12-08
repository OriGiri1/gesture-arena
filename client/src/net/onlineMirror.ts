/**
 * Client-side copy of the server's battle, rebuilt from `tick` messages so the same ArenaRenderer
 * can draw an online match. It never resolves anything itself: hits, collisions and KOs come only
 * from the server.
 *
 * Slots are swapped so the local player is always p1 (left, "You"), whichever slot the server gave;
 * for a p2 client every world x is mirrored (x → ARENA_W − x) to match.
 */
import { ARENA_W, createBattle, moveFighters, type Battle, type Shot, type SimEvent, type Slot, type Status } from '../game/sim/combat'
import { techById } from '../game/sim/combat'
import type { NatureId, StyleId, Technique } from '../shared/skills'
import type { FighterView, PlayerSlot, ServerMessage, WireEvent, WireShot } from './protocol'

type Tick = Extract<ServerMessage, { type: 'tick' }>

const hidden = new Map<Technique['delivery'], Technique>()
/** Stand-in for a technique Mist Shroud hides: drawn as a plain grey shot, named "？". */
function hiddenTech(delivery: Technique['delivery']): Technique {
  let t = hidden.get(delivery)
  if (!t) hidden.set(delivery, (t = { id: 'hidden', name: '？', set: 'basic', seals: ['rat', 'rat'], chakra: 0, cooldownMs: 0, delivery }))
  return t
}

export class OnlineMirror {
  readonly battle: Battle
  readonly me: PlayerSlot
  private readonly shots = new Map<number, Shot>()
  /** performance.now() − sim t, the smallest seen (the least-delayed tick). */
  private offset = Infinity
  /** Sim time the fighters' x values are extrapolated to. */
  private posT = 0

  constructor(me: PlayerSlot, natures: Record<PlayerSlot, NatureId[]>, styles?: Record<PlayerSlot, StyleId | null>) {
    this.me = me
    const them = me === 'p1' ? 'p2' : 'p1'
    this.battle = createBattle(natures[me], natures[them], { styles: { p1: styles?.[me], p2: styles?.[them] } })
  }

  /** Dead reckoning: walk and dash on from the last authoritative positions; the next tick corrects them. */
  private extrapolate() {
    const b = this.battle
    if (b.t > this.posT && b.winner === null) moveFighters(b, b.t - this.posT)
    this.posT = Math.max(this.posT, b.t)
  }

  private loc(s: PlayerSlot): Slot {
    return s === this.me ? 'p1' : 'p2'
  }

  /** Server world x → local world x. */
  private wx(x: number): number {
    return this.me === 'p1' ? x : ARENA_W - x
  }

  /** Sim time now, as best this client can tell (Phase 4 adds proper clock sync). */
  advance(now: number): void {
    if (this.offset !== Infinity && this.battle.winner === null) this.battle.t = Math.max(this.battle.t, now - this.offset)
    this.extrapolate()
  }

  apply(msg: Tick, now: number): void {
    const b = this.battle
    this.offset = Math.min(this.offset, now - msg.t)
    b.t = Math.max(b.t, msg.t)
    for (const [slot, view] of Object.entries(msg.fighters) as [PlayerSlot, FighterView][]) this.applyFighter(slot, view)
    this.posT = msg.t
    this.extrapolate()
    for (const w of msg.spawn) this.spawn(w)
    for (const e of msg.events) {
      const ev = this.event(e)
      if (ev) b.events.push(ev)
    }
    b.shots = b.shots.filter((s) => s.alive)
    for (const [id, s] of this.shots) if (!s.alive) this.shots.delete(id)
  }

  private applyFighter(slot: PlayerSlot, v: FighterView) {
    const f = this.battle.fighters[this.loc(slot)]
    f.hp = v.hp
    f.chakra = v.chakra
    f.wallHp = v.wall_hp
    f.holds = new Set(v.holds)
    f.statuses = new Map(Object.entries(v.statuses) as [Status, number][])
    f.x = this.wx(v.x)
    f.move = v.move
    f.jumpAt = v.jump_at ?? -Infinity
    f.jumpBase = v.jump_base
    f.dashUntil = v.dash_until ?? -Infinity
    f.dashDir = v.dash_dir * (this.me === 'p1' ? 1 : -1)
    f.wallX = this.wx(v.wall_x)
    if (slot === this.me) f.cooldowns = new Map(Object.entries(v.cooldowns))
  }

  private spawn(w: WireShot) {
    const s: Shot = {
      id: w.id,
      owner: this.loc(w.owner),
      tech: (w.tech && techById(w.tech)) || hiddenTech(w.delivery),
      hit: w.hit,
      launchAt: w.launch_at,
      speed: w.speed ?? Infinity,
      x0: this.wx(w.x0),
      weight: w.weight,
      nature: w.nature,
      reflected: w.reflected,
      launched: w.launched,
      alive: true,
    }
    this.shots.set(s.id, s)
    this.battle.shots.push(s)
  }

  private event(e: WireEvent): SimEvent | null {
    const shot = (id: number) => this.shots.get(id)
    switch (e.type) {
      case 'cast':
        return { type: 'cast', slot: this.loc(e.slot), tech: (e.tech && techById(e.tech)) || hiddenTech('projectile'), t: e.t }
      case 'launch': {
        const s = shot(e.shot)
        if (!s) return null
        s.launched = true
        s.x0 = this.wx(e.x0)
        return { type: 'launch', shot: s, t: e.t }
      }
      case 'collide': {
        const losers = e.losers.map(shot).filter((s): s is Shot => !!s)
        for (const s of losers) s.alive = false
        const x = this.wx(e.x)
        return { type: 'collide', winner: e.winner === null ? null : (shot(e.winner) ?? null), losers, x, t: e.t }
      }
      case 'hit': {
        const s = shot(e.shot)
        if (!s) return null
        s.alive = false
        return { type: 'hit', shot: s, target: this.loc(e.target), damage: e.damage, block: e.block, t: e.t }
      }
      case 'expire': {
        const s = shot(e.shot)
        if (!s) return null
        s.alive = false
        return { type: 'expire', shot: s, t: e.t }
      }
      case 'parry': {
        const s = shot(e.shot)
        if (!s) return null
        s.alive = false
        return { type: 'parry', shot: s, by: this.loc(e.by), t: e.t }
      }
      case 'ko':
        this.battle.winner = e.winner === 'draw' ? 'draw' : this.loc(e.winner)
        return { type: 'ko', winner: this.battle.winner, t: e.t }
      case 'burn':
      case 'status':
      case 'hold':
      case 'interrupt':
      case 'move':
        return { ...e, slot: this.loc(e.slot) }
    }
  }
}
