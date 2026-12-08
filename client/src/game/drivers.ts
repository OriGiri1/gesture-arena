/**
 * What a Fight plays against. The Fight screen owns input (seats, camera, keyboard), the renderer
 * and the results; a driver owns the battle: a local sim (vs the Ink Oni, or two players on one
 * camera) or the server's battle mirrored over the network (net/onlineDriver).
 */
import { cast, createBattle, dash, has, jump, setHold, setMove, step, STEP_MS, type Battle, type HoldKind, type LoadoutExtras, type MoveDir, type Slot } from './sim/combat'
import { bossNatures, InkOni, mulberry32, type Difficulty } from './ai/bossFsm'
import type { NatureId, SealId, StyleId } from '../shared/skills'

export interface Driver {
  /** What the renderer draws. The local player is always p1. */
  readonly battle: Battle
  /** Rejected casts and holds, including ones the server sends back later. The Fight sets this. */
  onReject: (slot: Slot, why: string) => void
  seal(slot: Slot, seal: SealId): void
  cast(slot: Slot, techId: string): void
  hold(slot: Slot, kind: HoldKind, active: boolean): void
  /** Movement, relative to facing: +1 toward the opponent. move() holds until changed. */
  move(slot: Slot, dir: MoveDir): void
  dash(slot: Slot, dir: -1 | 1): void
  jump(slot: Slot): void
  /** Moves time forward, leaving new events in battle.events. `frozen` (paused, hit-stop) only holds a local sim. */
  update(now: number, dtMs: number, frozen: boolean): void
  /** The right-hand stamp strip (null = hidden by Mist), or null when a second local seat fills it. */
  opponentStrip(now: number): readonly (SealId | null)[] | null
  dispose(): void
}

export function localDriver(p1: NatureId[], p2: NatureId[], boss?: InkOni, extras?: LoadoutExtras): Driver {
  const b = createBattle(p1, p2, extras)
  let acc = 0
  const d: Driver = {
    battle: b,
    onReject: () => undefined,
    seal: () => undefined,
    cast(slot, id) {
      const why = cast(b, slot, id)
      if (why) d.onReject(slot, why)
    },
    hold(slot, kind, active) {
      const why = setHold(b, slot, kind, active)
      if (why && active) d.onReject(slot, why)
    },
    move: (slot, dir) => void setMove(b, slot, dir),
    dash(slot, dir) {
      const why = dash(b, slot, dir)
      if (why) d.onReject(slot, why)
    },
    jump(slot) {
      const why = jump(b, slot)
      if (why && why !== 'airborne') d.onReject(slot, why)
    },
    update(_now, dt, frozen) {
      if (!frozen && b.winner === null) acc += dt
      while (acc >= STEP_MS && b.winner === null) {
        boss?.update(b)
        step(b)
        acc -= STEP_MS
      }
    },
    opponentStrip() {
      if (!boss) return null
      const tg = boss.telegraph
      if (!tg) return []
      return has(b.fighters.p2, 'mist', b.t) ? tg.shown.map(() => null) : tg.shown
    },
    dispose: () => undefined,
  }
  return d
}

/** Vs the Ink Oni. The player's Style and run Scrolls apply; the boss fights without either. */
export function bossDriver(natures: NatureId[], difficulty: Difficulty, style: StyleId | null, scrolls: readonly string[]): Driver {
  const seed = (Math.random() * 2 ** 32) >>> 0
  const extras = { styles: { p1: style }, scrolls: { p1: scrolls } }
  return localDriver(natures, bossNatures(natures, difficulty, mulberry32(seed)), new InkOni('p2', difficulty, seed), extras)
}
