import { describe, expect, it } from 'vitest'
import { buildTrie } from '../cv/comboStateMachine'
import { CLASS_LABELS, combineMods, sealById, skills, type NatureId } from './skills'

describe('skills.json', () => {
  it('has 12 seals plus idle as classifier classes', () => {
    expect(skills.seals).toHaveLength(12)
    expect(CLASS_LABELS).toHaveLength(13)
    expect(CLASS_LABELS.at(-1)).toBe('idle')
  })

  it('is prefix-free across all 30 techniques (27 + one per Style), so casts never wait', () => {
    expect(skills.techniques).toHaveLength(30)
    expect(() => buildTrie(skills.techniques)).not.toThrow()
  })

  it('uses only known seals, and only weave seals open a sequence', () => {
    for (const t of skills.techniques) {
      for (const s of t.seals) expect(sealById.has(s), `${t.id}: ${s}`).toBe(true)
      const first = sealById.get(t.seals[0])!
      if (t.seals.length === 1) expect(first.kind, t.id).toBe('basic')
      else expect(first.kind, t.id).toBe('weave')
    }
  })

  it('holds are single basic seals with hold parameters', () => {
    for (const t of skills.techniques.filter((t) => t.delivery === 'hold')) {
      expect(t.seals).toHaveLength(1)
      expect(t.hold).toBeDefined()
    }
  })

  it('gives every nature 4 techniques with exactly one ultimate', () => {
    for (const n of skills.natures) {
      const set = skills.techniques.filter((t) => t.set === n.id)
      expect(set, n.id).toHaveLength(4)
      expect(set.filter((t) => t.ultimate), n.id).toHaveLength(1)
    }
  })

  it('gives every Style exactly one movement technique and stacks Scroll mods', () => {
    for (const s of skills.styles) expect(skills.techniques.filter((t) => t.set === s.id), s.id).toHaveLength(1)
    const m = combineMods('swift', ['fleet_feet', 'air_step'])
    expect(m.walk).toBeCloseTo(1.2 * 1.15)
    expect(m.jumps).toBe(3)
  })

  it('gives every attack a VFX archetype, using all nine', () => {
    const attacks = skills.techniques.filter((t) => ['projectile', 'ground', 'beam'].includes(t.delivery))
    for (const t of attacks) expect(t.vfx, t.id).toBeDefined()
    expect(new Set(attacks.map((t) => t.vfx)).size).toBe(9)
  })

  it('nature advantages form a single 5-cycle', () => {
    const beats = new Map(skills.natures.map((n) => [n.id, n.beats]))
    const seen = new Set<NatureId>()
    let cur: NatureId = 'fire'
    for (let i = 0; i < 5; i++) {
      seen.add(cur)
      cur = beats.get(cur)!
    }
    expect(cur).toBe('fire')
    expect(seen.size).toBe(5)
  })
})
