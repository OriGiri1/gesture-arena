import { describe, expect, it } from 'vitest'
import vectorFile from '../../../../shared/combat-vectors.json'
import { canCast, cast, createBattle, dash, jump, setHold, setMove, step, STEP_MS, type Battle, type HoldKind, type MoveDir, type Slot } from './combat'
import type { NatureId, StyleId } from '../../shared/skills'

interface Action { t: number; slot: Slot; cast?: string; hold?: HoldKind; active?: boolean; move?: MoveDir; dash?: -1 | 1; jump?: boolean }
interface FighterExpect { hp?: number; chakra?: number; holds?: HoldKind[]; x?: number }
interface Vector {
  name: string
  natures: Record<Slot, NatureId[]>
  styles?: Partial<Record<Slot, StyleId>>
  scrolls?: Partial<Record<Slot, string[]>>
  actions: Action[]
  rejects?: Record<string, string>
  checkpoints: ({ t: number } & Partial<Record<Slot, FighterExpect>>)[]
}

/** Runs a vector: actions fire on the first tick at or after their time, then checkpoints are compared. */
function run(v: Vector) {
  const b = createBattle(v.natures.p1, v.natures.p2, { styles: v.styles, scrolls: v.scrolls })
  const rejects: Record<string, string> = {}
  let next = 0
  const until = (t: number) => {
    while (b.t < t - 1e-6) {
      while (next < v.actions.length && v.actions[next].t <= b.t + 1e-6) {
        const a = v.actions[next]
        const r = a.cast ? cast(b, a.slot, a.cast)
          : a.move !== undefined ? setMove(b, a.slot, a.move)
          : a.dash !== undefined ? dash(b, a.slot, a.dash)
          : a.jump ? jump(b, a.slot)
          : setHold(b, a.slot, a.hold!, a.active ?? true)
        if (r) rejects[next] = r
        next++
      }
      step(b, STEP_MS)
    }
  }
  return { b, rejects, until }
}

describe('combat vectors (shared with the server)', () => {
  for (const v of (vectorFile as { vectors: Vector[] }).vectors) {
    it(v.name, () => {
      const { b, rejects, until } = run(v)
      for (const cp of v.checkpoints) {
        until(cp.t)
        for (const slot of ['p1', 'p2'] as const) {
          const exp = cp[slot]
          if (!exp) continue
          const f = b.fighters[slot]
          if (exp.hp !== undefined) expect(f.hp, `${slot} hp at ${cp.t}`).toBeCloseTo(exp.hp, 6)
          if (exp.chakra !== undefined) expect(f.chakra, `${slot} chakra at ${cp.t}`).toBeCloseTo(exp.chakra, 1)
          if (exp.holds !== undefined) expect([...f.holds].sort()).toEqual([...exp.holds].sort())
          if (exp.x !== undefined) expect(Math.abs(f.x - exp.x), `${slot} x at ${cp.t}`).toBeLessThan(0.5)
        }
      }
      expect(rejects).toEqual(v.rejects ?? {})
    })
  }
})

const fresh = (): Battle => createBattle(['fire', 'water'], ['wind', 'earth'])
const runFor = (b: Battle, ms: number) => {
  for (let t = 0; t < ms; t += STEP_MS) step(b)
}

describe('combat sim', () => {
  it('rejects out-of-loadout, cooldown and chakra', () => {
    const b = fresh()
    expect(cast(b, 'p1', 'gale_slice')).toBe('not_in_loadout')
    expect(cast(b, 'p1', 'needle')).toBeNull()
    expect(cast(b, 'p1', 'needle')).toBe('cooldown')
    expect(cast(b, 'p1', 'vermilion_phoenix')).toBe('chakra')
    expect(cast(b, 'p1', 'wing_guard')).toBe('unknown_technique') // holds go through setHold
  })

  it('declares a winner at 0 HP and stops', () => {
    const b = fresh()
    b.fighters.p2.hp = 5
    cast(b, 'p1', 'needle')
    runFor(b, 1000)
    expect(b.winner).toBe('p1')
    expect(b.events.some((e) => e.type === 'ko')).toBe(true)
    expect(canCast(b, 'p1', 'palm_burst')).toBe('over')
  })

  it('tailwind speeds projectiles and shortens cooldowns', () => {
    const b = createBattle(['wind', 'earth'], ['fire', 'water'])
    cast(b, 'p1', 'tailwind')
    cast(b, 'p1', 'needle')
    expect(b.fighters.p1.cooldowns.get('needle')).toBeCloseTo(600 * 0.7)
    runFor(b, 520) // 1200 / (1.6 * 1.5) = 500 ms
    expect(b.fighters.p2.hp).toBe(94)
  })

  it('healing spring restores HP over time and a hit cancels it', () => {
    const b = createBattle(['water', 'fire'], ['wind', 'earth'])
    b.fighters.p1.hp = 50
    cast(b, 'p1', 'healing_spring')
    runFor(b, 1000)
    expect(b.fighters.p1.hp).toBeCloseTo(55, 0)
    cast(b, 'p2', 'needle')
    runFor(b, 2500)
    // Heal runs 750 ms more while the needle flies (+3.75), then the hit (-6) ends it for good.
    expect(b.fighters.p1.hp).toBeCloseTo(55 + 3.75 - 6, 0)
    expect(b.fighters.p1.statuses.has('heal')).toBe(false)
  })

  it('guard drains chakra and drops when it runs out', () => {
    const b = fresh()
    b.fighters.p2.chakra = 10
    setHold(b, 'p2', 'guard', true) // costs 8 → 2 left, then -2/s net
    runFor(b, 1100)
    expect(b.fighters.p2.holds.has('guard')).toBe(false)
    expect(b.fighters.p2.cooldowns.get('wing_guard')).toBeGreaterThan(b.t)
  })
})
