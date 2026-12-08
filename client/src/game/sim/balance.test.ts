/**
 * Balance check by self-play: the same AI pilots every loadout against every other, swapping sides.
 * AI play is not human play, but a loadout that wins far more or less than half here has a
 * numbers problem (damage per chakra, cooldowns) rather than a skill problem.
 */
import { describe, expect, it } from 'vitest'
import { tournament } from './selfPlay'

describe('balance (AI self-play)', () => {
  it('no loadout wins under 35% or over 65% of its fights', () => {
    const rates = tournament(8)
    const table = [...rates].sort((x, y) => y[1] - x[1]).map(([k, r]) => `${k.padEnd(16)} ${(r * 100).toFixed(1)}%`)
    console.log(table.join('\n'))
    for (const [k, r] of rates) {
      expect(r, k).toBeGreaterThanOrEqual(0.35)
      expect(r, k).toBeLessThanOrEqual(0.65)
    }
  }, 120_000)
})
