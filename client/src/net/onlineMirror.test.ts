import { describe, expect, it } from 'vitest'
import { OnlineMirror } from './onlineMirror'
import type { FighterView, ServerMessage, WireShot } from './protocol'
import { splitHands } from '../cv/splitHands'
import type { Hand } from '../cv/landmarkNormalizer'

type Tick = Extract<ServerMessage, { type: 'tick' }>
const fv = (hp: number, x = 200): FighterView => ({ hp, chakra: 100, holds: [], statuses: {}, cooldowns: {}, wall_hp: 0, x, move: 0, jump_at: null, jump_base: 0, dash_until: null, dash_dir: 0, wall_x: 0 })
const shot = (o: Partial<WireShot>): WireShot => ({
  id: 1, owner: 'p1', tech: 'needle', delivery: 'projectile', hit: 0, launch_at: 0, speed: 1.6, x0: 200, weight: 1,
  nature: null, reflected: false, launched: false, ...o,
})
const tick = (o: Partial<Tick>): Tick => ({ type: 'tick', t: 0, fighters: { p1: fv(100), p2: fv(100) }, spawn: [], events: [], ...o })

describe('OnlineMirror', () => {
  it('puts the local player on the left even when the server calls them p2', () => {
    const m = new OnlineMirror('p2', { p1: ['fire', 'water'], p2: ['wind', 'earth'] })
    expect(m.battle.fighters.p1.natures).toEqual(['wind', 'earth'])
    m.apply(tick({ t: 100, fighters: { p1: fv(80, 300), p2: fv(55, 1400) } }), 1000)
    expect(m.battle.fighters.p1.hp).toBe(55)
    expect(m.battle.fighters.p2.hp).toBe(80)
    // World x is mirrored with the slots, so we stand on the left: 1600 − 1400 = 200.
    expect(m.battle.fighters.p1.x).toBe(200)
    expect(m.battle.fighters.p2.x).toBe(1300)

    // The server's p1 throws a needle at us: on our screen it comes from the right.
    m.apply(tick({ t: 116, spawn: [shot({ id: 7 })], events: [{ type: 'cast', slot: 'p1', tech: 'needle', t: 116 }] }), 1016)
    expect(m.battle.shots[0].owner).toBe('p2')
    expect(m.battle.shots[0].x0).toBe(1400)
    expect(m.battle.events[0]).toMatchObject({ type: 'cast', slot: 'p2' })

    m.apply(tick({ t: 900, events: [{ type: 'hit', shot: 7, target: 'p2', damage: 6, block: 'none', t: 900 }] }), 1800)
    expect(m.battle.shots).toEqual([])
    expect(m.battle.events.at(-1)).toMatchObject({ type: 'hit', target: 'p1', damage: 6 })
  })

  it('draws a Mist-hidden technique as a plain "？" shot', () => {
    const m = new OnlineMirror('p1', { p1: ['fire', 'water'], p2: ['water', 'earth'] })
    m.apply(tick({ spawn: [shot({ owner: 'p2', tech: null, delivery: 'ground' })], events: [{ type: 'cast', slot: 'p2', tech: null, t: 0 }] }), 0)
    expect(m.battle.shots[0].tech).toMatchObject({ name: '？', delivery: 'ground', set: 'basic' })
    expect(m.battle.events[0]).toMatchObject({ type: 'cast', tech: { name: '？' } })
  })

  it('mirrors collision x and follows server time from the least-delayed tick', () => {
    const m = new OnlineMirror('p2', { p1: ['fire', 'water'], p2: ['wind', 'earth'] })
    m.apply(tick({ t: 200, spawn: [shot({ id: 1 }), shot({ id: 2, owner: 'p2' })] }), 1300) // 100 ms late
    m.apply(tick({ t: 300, events: [{ type: 'collide', winner: null, losers: [1, 2], x: 400, t: 300 }] }), 1340) // 40 ms late
    expect(m.battle.events.at(-1)).toMatchObject({ type: 'collide', x: 1200 }) // 1600 − 400
    expect(m.battle.shots).toEqual([])
    m.advance(1440)
    expect(m.battle.t).toBe(400)
  })

  it('walks and dashes fighters on between ticks, and the next tick corrects them', () => {
    const m = new OnlineMirror('p1', { p1: ['fire', 'water'], p2: ['wind', 'earth'] })
    const walking = { ...fv(100, 1400), move: 1 as const }
    const dashing = { ...fv(100, 200), dash_until: 180, dash_dir: 1 as const }
    m.apply(tick({ t: 0, fighters: { p1: dashing, p2: walking } }), 1000)
    m.advance(1500)
    expect(m.battle.fighters.p2.x).toBeCloseTo(1400 - 260 * 0.5) // walking toward us at 260 px/s
    expect(m.battle.fighters.p1.x).toBeCloseTo(200 + 480) // the whole dash, no further
    m.apply(tick({ t: 520, fighters: { p1: fv(100, 680), p2: { ...walking, x: 1260 } } }), 1520)
    expect(m.battle.fighters.p2.x).toBe(1260)
  })
})

describe('splitHands', () => {
  const at = (x: number): Hand => Array.from({ length: 21 }, () => ({ x, y: 0.5, z: 0 }))
  it('gives the raw-right half to the left player and ignores the centre band', () => {
    const [p1, p2] = splitHands([at(0.8), at(0.2), at(0.51), at(0.6)])
    expect(p1.map((h) => h[9].x)).toEqual([0.8, 0.6])
    expect(p2.map((h) => h[9].x)).toEqual([0.2])
  })
})
