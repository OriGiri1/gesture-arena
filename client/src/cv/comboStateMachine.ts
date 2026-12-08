import type { SealId, Technique } from '../shared/skills'

/**
 * Two stages turn per-frame classifier output into game input:
 *  1. SealDebouncer: a seal "locks" after N confident frames of the same label (one dropped
 *     frame tolerated), fires once, and can't fire again until the label changes.
 *  2. ComboStateMachine: locked seals walk a prefix-free trie of the loadout's techniques.
 *     A completed sequence casts at once. A seal that breaks the sequence is replayed as if
 *     the buffer were empty, so input is never eaten. Holds (Bird, Dog) start only from an
 *     empty buffer: a hold seal that breaks a sequence is dropped, so a longer combo always wins.
 */

export type ClassLabel = SealId | 'idle'

export type ComboEvent =
  | { type: 'lock'; seal: SealId; t: number }
  | { type: 'release'; seal: SealId; t: number }
  | { type: 'progress'; seals: SealId[]; next: SealId[]; t: number }
  | { type: 'cast'; technique: Technique; seals: SealId[]; t: number }
  | { type: 'hold'; technique: Technique; active: boolean; t: number }
  | { type: 'break'; seals: SealId[]; t: number }
  | { type: 'fizzle'; seals: SealId[]; t: number }
  | { type: 'unused'; seal: SealId; t: number }

export type ComboListener = (e: ComboEvent) => void

export interface LockConfig {
  minConfidence: number
  frames: number
  maxDroppedFrames: number
}

export class SealDebouncer {
  private candidate: SealId | null = null
  private streak = 0
  private misses = 0
  private alt: SealId | null = null
  private altStreak = 0
  private locked: SealId | null = null
  private readonly cfg: LockConfig

  constructor(cfg: LockConfig) {
    this.cfg = cfg
    if (cfg.frames < 1) throw new RangeError('frames must be >= 1')
    if (cfg.maxDroppedFrames < 0) throw new RangeError('maxDroppedFrames must be >= 0')
  }

  /** Feed one detection frame. Calls `emit` with lock/release events. */
  push(label: ClassLabel, confidence: number, t: number, emit: ComboListener): void {
    const seal = label !== 'idle' && confidence >= this.cfg.minConfidence ? label : null

    if (seal !== null && this.candidate === null) {
      this.candidate = seal
      this.streak = 1
      this.misses = 0
    } else if (seal !== null && seal === this.candidate) {
      this.streak++
      this.misses = 0
      this.alt = null
      this.altStreak = 0
    } else if (this.candidate !== null) {
      this.misses++
      if (seal === null) {
        this.alt = null
        this.altStreak = 0
      } else if (seal === this.alt) {
        this.altStreak++
      } else {
        this.alt = seal
        this.altStreak = 1
      }
      if (this.misses > this.cfg.maxDroppedFrames) {
        if (this.locked === this.candidate) {
          emit({ type: 'release', seal: this.locked, t })
          this.locked = null
        }
        this.candidate = this.alt
        this.streak = this.altStreak
        this.misses = 0
        this.alt = null
        this.altStreak = 0
      }
    }

    if (this.candidate !== null && this.streak >= this.cfg.frames && this.locked !== this.candidate) {
      this.locked = this.candidate
      emit({ type: 'lock', seal: this.locked, t })
    }
  }

  /** Frames accumulated toward the current lock, 0..1 (drives the brush ring in the UI). */
  get progress(): number {
    if (this.candidate === null || this.locked === this.candidate) return 0
    return Math.min(1, this.streak / this.cfg.frames)
  }

  get pending(): SealId | null {
    return this.locked === this.candidate ? null : this.candidate
  }

  reset(t: number, emit: ComboListener): void {
    if (this.locked !== null) emit({ type: 'release', seal: this.locked, t })
    this.candidate = this.alt = this.locked = null
    this.streak = this.misses = this.altStreak = 0
  }
}

interface TrieNode {
  children: Map<SealId, TrieNode>
  technique: Technique | null
}

const newNode = (): TrieNode => ({ children: new Map(), technique: null })

/** Builds the seal trie. Throws if any sequence is empty, duplicated, or a prefix of another. */
export function buildTrie(techniques: readonly Technique[]): TrieNode {
  const root = newNode()
  for (const tech of techniques) {
    if (tech.seals.length === 0) throw new Error(`${tech.id} has no seals`)
    let node = root
    for (const seal of tech.seals) {
      if (node.technique) throw new Error(`${node.technique.id} is a prefix of ${tech.id}`)
      let child = node.children.get(seal)
      if (!child) {
        child = newNode()
        node.children.set(seal, child)
      }
      node = child
    }
    if (node.technique) throw new Error(`${node.technique.id} and ${tech.id} share a sequence`)
    if (node.children.size > 0) throw new Error(`${tech.id} is a prefix of another technique`)
    node.technique = tech
  }
  return root
}

export class ComboStateMachine {
  private readonly root: TrieNode
  private node: TrieNode
  private buffer: SealId[] = []
  private lastSealT = 0
  private hold: { seal: SealId; technique: Technique } | null = null
  private readonly interSealGapMs: number

  constructor(techniques: readonly Technique[], interSealGapMs: number) {
    this.interSealGapMs = interSealGapMs
    this.root = buildTrie(techniques)
    this.node = this.root
  }

  /** Call every frame so a stalled sequence fizzles on time even without new seals. */
  tick(t: number, emit: ComboListener): void {
    if (this.buffer.length > 0 && t - this.lastSealT > this.interSealGapMs) {
      emit({ type: 'fizzle', seals: this.buffer, t })
      this.clear()
    }
  }

  onLock(seal: SealId, t: number, emit: ComboListener): void {
    this.tick(t, emit)

    let broke = false
    if (this.buffer.length > 0) {
      const child = this.node.children.get(seal)
      if (child) {
        this.advance(seal, child, t, emit)
        return
      }
      emit({ type: 'break', seals: this.buffer, t })
      this.clear()
      broke = true
    }

    const child = this.root.children.get(seal)
    // A hold seal that breaks a weave was meant to finish a combo, not to start Gather Chakra / Wing Guard.
    if (!child || (broke && child.technique?.delivery === 'hold')) {
      emit({ type: 'unused', seal, t })
      return
    }
    if (child.technique?.delivery === 'hold') {
      this.hold = { seal, technique: child.technique }
      emit({ type: 'hold', technique: child.technique, active: true, t })
      return
    }
    this.advance(seal, child, t, emit)
  }

  onRelease(seal: SealId, t: number, emit: ComboListener): void {
    if (this.hold?.seal === seal) {
      emit({ type: 'hold', technique: this.hold.technique, active: false, t })
      this.hold = null
    }
  }

  /** Seals that legally continue the current sequence (ghost stamps); root seals when idle. */
  nextSeals(): SealId[] {
    return [...this.node.children.keys()]
  }

  get sequence(): readonly SealId[] {
    return this.buffer
  }

  /** Share of the inter-seal window left at time t, 0..1 (0 when no sequence is in progress). */
  gapLeft(t: number): number {
    if (this.buffer.length === 0) return 0
    return Math.max(0, Math.min(1, 1 - (t - this.lastSealT) / this.interSealGapMs))
  }

  private advance(seal: SealId, child: TrieNode, t: number, emit: ComboListener): void {
    const seals = [...this.buffer, seal]
    if (child.technique) {
      emit({ type: 'cast', technique: child.technique, seals, t })
      this.clear()
      return
    }
    this.buffer = seals
    this.node = child
    this.lastSealT = t
    emit({ type: 'progress', seals, next: [...child.children.keys()], t })
  }

  private clear(): void {
    this.buffer = []
    this.node = this.root
  }
}

/** Debouncer + combo FSM for one player. */
export class SealPipeline {
  readonly debouncer: SealDebouncer
  readonly combo: ComboStateMachine
  private readonly route: ComboListener
  private readonly listener: ComboListener

  constructor(techniques: readonly Technique[], lock: LockConfig, interSealGapMs: number, listener: ComboListener) {
    this.listener = listener
    this.debouncer = new SealDebouncer(lock)
    this.combo = new ComboStateMachine(techniques, interSealGapMs)
    this.route = (e) => {
      this.listener(e)
      if (e.type === 'lock') this.combo.onLock(e.seal, e.t, this.listener)
      else if (e.type === 'release') this.combo.onRelease(e.seal, e.t, this.listener)
    }
  }

  /** One classifier frame: label, its softmax confidence, timestamp in ms. */
  push(label: ClassLabel, confidence: number, t: number): void {
    this.debouncer.push(label, confidence, t, this.route)
    this.combo.tick(t, this.listener)
  }
}
