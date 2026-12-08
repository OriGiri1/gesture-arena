/** Self-play tournament used by the balance test: the same AI pilots every loadout. */
import { createBattle, step, type Slot } from './combat'
import { InkOni } from '../ai/bossFsm'
import { skills, type NatureId } from '../../shared/skills'

const NATURES = skills.natures.map((n) => n.id)
export const LOADOUTS: NatureId[][] = NATURES.flatMap((a, i) => NATURES.slice(i + 1).map((b) => [a, b]))
const LIMIT_MS = 120_000

export function fight(a: NatureId[], b: NatureId[], seed: number): Slot | 'draw' {
  const battle = createBattle(a, b)
  const ais = [new InkOni('p1', 'normal', seed), new InkOni('p2', 'normal', seed * 7919 + 1)]
  while (battle.winner === null && battle.t < LIMIT_MS) {
    for (const ai of ais) ai.update(battle)
    step(battle)
    battle.events.length = 0
  }
  if (battle.winner) return battle.winner
  const { p1, p2 } = battle.fighters
  return p1.hp === p2.hp ? 'draw' : p1.hp > p2.hp ? 'p1' : 'p2'
}

export function tournament(seeds: number): Map<string, number> {
  const score = new Map<string, { w: number; n: number }>(LOADOUTS.map((l) => [l.join('+'), { w: 0, n: 0 }]))
  for (const a of LOADOUTS)
    for (const b of LOADOUTS) {
      if (a === b) continue
      for (let s = 1; s <= seeds; s++) {
        const r = fight(a, b, s)
        const sa = score.get(a.join('+'))!
        sa.n++
        sa.w += r === 'p1' ? 1 : r === 'draw' ? 0.5 : 0
        const sb = score.get(b.join('+'))!
        sb.n++
        sb.w += r === 'p2' ? 1 : r === 'draw' ? 0.5 : 0
      }
    }
  return new Map([...score].map(([k, v]) => [k, v.w / v.n]))
}

