import { describe, expect, it } from 'vitest'
import { bossNatures, InkOni, mulberry32 } from './bossFsm'
import { cast, createBattle, setHold, step, type SimEvent } from '../sim/combat'
import { skills } from '../../shared/skills'

const beats = new Map(skills.natures.map((n) => [n.id, n.beats]))

function fight(difficulty: 'easy' | 'normal' | 'hard', ms: number, seed = 3) {
  const boss = new InkOni('p2', difficulty, seed)
  const b = createBattle(['fire', 'water'], bossNatures(['fire', 'water'], difficulty, mulberry32(seed)))
  const casts: { t: number; id: string }[] = []
  const telegraphs: { t: number; id: string }[] = []
  let wasTelegraphing = false
  for (let t = 0; t < ms; t += 1000 / 60) {
    boss.update(b)
    if (boss.telegraph && !wasTelegraphing) telegraphs.push({ t: b.t, id: boss.telegraph.tech.id })
    wasTelegraphing = boss.telegraph !== null
    step(b)
    for (const e of b.events.splice(0) as SimEvent[]) if (e.type === 'cast' && e.slot === 'p2') casts.push({ t: e.t, id: e.tech.id })
  }
  return { b, boss, casts, telegraphs }
}

describe('InkOni', () => {
  it('hard counter-picks natures that beat the player', () => {
    const n = bossNatures(['fire', 'water'], 'hard', mulberry32(1))
    expect(n.map((x) => beats.get(x)).sort()).toEqual(['fire', 'water'])
  })

  it('always telegraphs before it casts, for at least the telegraph time', () => {
    const { casts, telegraphs } = fight('normal', 20_000)
    expect(casts.length).toBeGreaterThan(3)
    for (const c of casts) {
      const tg = telegraphs.filter((x) => x.id === c.id && x.t <= c.t).at(-1)
      expect(tg, c.id).toBeDefined()
      expect(c.t - tg!.t).toBeGreaterThanOrEqual(500 - 1)
    }
  })

  it('only uses its first nature while above 66% HP', () => {
    const { b, casts } = fight('normal', 15_000)
    const first = b.fighters.p2.natures[0]
    const second = b.fighters.p2.natures[1]
    expect(casts.some((c) => skills.techniques.find((t) => t.id === c.id)!.set === second)).toBe(false)
    expect(first).not.toBe(second)
  })

  it('is exposed (takes 1.5x) right after attacking', () => {
    const { b, boss } = fight('easy', 0)
    for (let i = 0; i < 2000 && boss.state !== 'recover'; i++) {
      boss.update(b)
      step(b)
    }
    expect(boss.state).toBe('recover')
    expect(b.fighters.p2.statuses.get('exposed')).toBeGreaterThan(b.t)
    // Isolate the counter window: clear the boss's own shot in flight and any barrier it raised.
    b.shots = []
    for (const s of ['wall_destroy', 'wall_absorb', 'decoy', 'full_block', 'invulnerable'] as const) b.fighters.p2.statuses.delete(s)
    b.fighters.p2.holds.clear()
    const hp = b.fighters.p2.hp
    b.fighters.p1.cooldowns.clear()
    b.fighters.p1.chakra = 100
    expect(cast(b, 'p1', 'needle')).toBeNull()
    for (let i = 0; i < 60; i++) step(b) // needle lands in 750 ms; recover lasts 1300 ms on easy
    expect(hp - b.fighters.p2.hp).toBeCloseTo(9)
  })

  it('a silence during its telegraph cancels the weave', () => {
    const boss = new InkOni('p2', 'normal', 5)
    const b = createBattle(['fire', 'water'], ['wind', 'earth'])
    for (let i = 0; i < 600 && boss.state !== 'telegraph'; i++) {
      boss.update(b)
      step(b)
    }
    expect(boss.state).toBe('telegraph')
    b.fighters.p2.statuses.set('silence', b.t + 1500)
    boss.update(b)
    expect(boss.state).toBe('idle')
    expect(boss.telegraph).toBeNull()
  })

  it('obeys chakra: never casts with too little', () => {
    const { b } = fight('hard', 30_000, 9)
    expect(b.fighters.p2.chakra).toBeGreaterThanOrEqual(0)
    expect(setHold(b, 'p2', 'guard', false)).toBeNull()
  })
})
