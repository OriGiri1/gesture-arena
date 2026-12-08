import raw from '../../../shared/skills.json'

export type SealId =
  | 'rat' | 'ox' | 'tiger' | 'hare' | 'dragon' | 'snake'
  | 'horse' | 'ram' | 'monkey' | 'bird' | 'dog' | 'boar'
export type NatureId = 'fire' | 'wind' | 'lightning' | 'earth' | 'water'
export type StyleId = 'swift' | 'rooted' | 'phantom'
/** How a technique looks and sounds in flight and on impact (game/render/vfx.ts). */
export type Archetype = 'needle' | 'ring' | 'flame' | 'lance' | 'crescent' | 'bolt' | 'rock' | 'spikes' | 'water'
export type TechniqueSet = 'basic' | 'universal' | NatureId | StyleId

/** Movement modifiers from a Style or a Scroll. Multipliers multiply; the rest add. */
export interface Mods {
  walk?: number
  jumps?: number
  knockback?: number
  dashInvulnMs?: number
  range?: number
  regenPerS?: number
  /** Client-side: extra ms between seals (the sim never sees it). */
  gapMs?: number
}

export interface Style {
  id: StyleId
  name: string
  kanji: string
  blurb: string
  /** What a dash grants: dodge everything, take half damage without knockback, or leave a decoy. */
  dash: 'invulnerable' | 'armor' | 'afterimage'
  mods: Mods
}

/** PvE-only upgrade picked between bouts. */
export interface Scroll {
  id: string
  name: string
  kanji: string
  text: string
  mods: Mods
}
export type Delivery = 'projectile' | 'beam' | 'ground' | 'hold' | 'self' | 'debuff'

export interface Seal {
  id: SealId
  name: string
  kanji: string
  hands: 1 | 2
  kind: 'basic' | 'weave'
  pose: string
}

export interface Nature {
  id: NatureId
  name: string
  kanji: string
  color: string
  beats: NatureId
}

export interface Technique {
  id: string
  /** Attacks only: the look and sound family. */
  vfx?: Archetype
  name: string
  set: TechniqueSet
  seals: SealId[]
  chakra: number
  cooldownMs: number
  delivery: Delivery
  ultimate?: boolean
  damage?: number
  hits?: number
  hitIntervalMs?: number
  speed?: number
  weight?: number
  telegraphMs?: number
  guardPierceMultiplier?: number
  ignoresGuard?: boolean
  ignoresBarrier?: boolean
  interruptsWindup?: boolean
  /** px a shot flies before it fades; beams reach only this far. Unlimited when absent. */
  range?: number
  hold?: { chakraPerS: number; blockRatio: number; parryWindowMs: number; damageTakenMultiplier: number }
  /** movePx: displaces the caster on cast, + toward the opponent, − away (Husk Step's backflip). */
  effect?: { type: string; durationMs?: number; amount?: number; movePx?: number }
}

export interface SkillBook {
  version: number
  /** Spawn gap: fighters start this far apart. */
  lane: { distancePx: number }
  arena: {
    widthPx: number
    wallMarginPx: number
    minGapPx: number
    walkForwardPxS: number
    walkBackPxS: number
    dashPx: number
    dashMs: number
    dashInvulnMs: number
    dashCooldownMs: number
    jumpMs: number
    jumpApexPx: number
    pointBlankPx: number
    pointBlankMultiplier: number
    knockbackPerWeightPx: number
    knockbackMinWeight: number
    tailwindWalkMultiplier: number
    staticWalkMultiplier: number
    wallOffsetPx: number
  }
  resources: { hp: number; chakra: number; chakraRegenPerS: number }
  lock: {
    minConfidence: number
    frames: number
    maxDroppedFrames: number
    detectHz: number
    interSealGapMs: number
    minServerSealGapMs: number
  }
  natureAdvantageMultiplier: number
  styles: Style[]
  scrolls: Scroll[]
  interactionPriority: string[]
  seals: Seal[]
  natures: Nature[]
  techniques: Technique[]
}

// JSON imports widen literal unions to string; the shape is checked by skills.test.ts.
export const skills = raw as unknown as SkillBook

/** Classifier label order: the 12 seals, then IDLE. train.py must use the same order. */
export const CLASS_LABELS: readonly (SealId | 'idle')[] = [...skills.seals.map((s) => s.id), 'idle']

export const sealById = new Map(skills.seals.map((s) => [s.id, s]))

export const styleById = new Map(skills.styles.map((s) => [s.id, s]))
export const scrollById = new Map(skills.scrolls.map((s) => [s.id, s]))

/** Techniques available to a player with the given two natures and Style. */
export function loadoutTechniques(natures: readonly NatureId[], style?: StyleId | null): Technique[] {
  return skills.techniques.filter(
    (t) => t.set === 'basic' || t.set === 'universal' || natures.includes(t.set as NatureId) || t.set === style,
  )
}

/** A Style's mods with any Scrolls stacked on top. */
export function combineMods(style: StyleId | null | undefined, scrolls: readonly string[] = []): Required<Mods> {
  const m: Required<Mods> = { walk: 1, jumps: 1, knockback: 1, dashInvulnMs: 0, range: 1, regenPerS: 0, gapMs: 0 }
  for (const src of [style ? styleById.get(style)!.mods : {}, ...scrolls.map((id) => scrollById.get(id)!.mods)]) {
    m.walk *= src.walk ?? 1
    m.knockback *= src.knockback ?? 1
    m.range *= src.range ?? 1
    m.jumps += src.jumps ?? 0
    m.dashInvulnMs += src.dashInvulnMs ?? 0
    m.regenPerS += src.regenPerS ?? 0
    m.gapMs += src.gapMs ?? 0
  }
  return m
}
