import { describe, expect, it } from 'vitest'
import { buildTrie, SealDebouncer, SealPipeline, type ClassLabel, type ComboEvent } from './comboStateMachine'
import { loadoutTechniques, skills, type SealId, type Technique } from '../shared/skills'

const LOCK = { minConfidence: 0.85, frames: 4, maxDroppedFrames: 1 }
const FRAME = 1000 / 30

function debouncer() {
  const d = new SealDebouncer(LOCK)
  const events: ComboEvent[] = []
  let t = 0
  const feed = (labels: (ClassLabel | [ClassLabel, number])[]) => {
    for (const l of labels) {
      const [label, conf] = Array.isArray(l) ? l : [l, 0.95]
      d.push(label, conf, (t += FRAME), (e) => events.push(e))
    }
  }
  return { d, events, feed }
}

describe('SealDebouncer', () => {
  it('locks on the 4th confident frame, not before', () => {
    const { events, feed } = debouncer()
    feed(['rat', 'rat', 'rat'])
    expect(events).toHaveLength(0)
    feed(['rat'])
    expect(events.map((e) => e.type)).toEqual(['lock'])
  })

  it('ignores frames below 0.85 confidence', () => {
    const { events, feed } = debouncer()
    feed([['rat', 0.84], ['rat', 0.84], ['rat', 0.84], ['rat', 0.84], ['rat', 0.84]])
    expect(events).toHaveLength(0)
  })

  it('tolerates one dropped frame inside a lock', () => {
    const { events, feed } = debouncer()
    feed(['boar', 'boar', 'idle', 'boar', 'boar'])
    expect(events.map((e) => e.type)).toEqual(['lock'])
  })

  it('resets after two dropped frames', () => {
    const { events, feed } = debouncer()
    feed(['boar', 'boar', 'idle', 'idle', 'boar', 'boar'])
    expect(events).toHaveLength(0)
  })

  it('fires once while a pose is held, then releases', () => {
    const { events, feed } = debouncer()
    feed(new Array(20).fill('dog'))
    expect(events.map((e) => e.type)).toEqual(['lock'])
    feed(['idle', 'idle'])
    expect(events.map((e) => e.type)).toEqual(['lock', 'release'])
    feed(['dog', 'dog', 'dog', 'dog'])
    expect(events.map((e) => e.type)).toEqual(['lock', 'release', 'lock'])
  })

  it('switches straight from one seal to the next without losing frames', () => {
    const { events, feed } = debouncer()
    feed(['ox', 'ox', 'ox', 'ox', 'hare', 'hare', 'hare'])
    expect(events.map((e) => `${e.type}:${'seal' in e ? e.seal : ''}`)).toEqual(['lock:ox', 'release:ox'])
    feed(['hare'])
    expect(events.at(-1)).toMatchObject({ type: 'lock', seal: 'hare' })
  })

  it('a one-frame misread of another seal does not break a lock', () => {
    const { events, feed } = debouncer()
    feed(['tiger', 'tiger', 'hare', 'tiger', 'tiger'])
    expect(events).toEqual([expect.objectContaining({ type: 'lock', seal: 'tiger' })])
  })

  it('reports lock progress for the UI ring', () => {
    const { d, feed } = debouncer()
    feed(['ram', 'ram'])
    expect(d.progress).toBe(0.5)
    feed(['ram', 'ram'])
    expect(d.progress).toBe(0)
  })
})

/** Drives a full pipeline with already-locked seals: 4 frames per seal, `gapMs` between seals. */
function weave(techniques: readonly Technique[] = skills.techniques) {
  const events: ComboEvent[] = []
  const p = new SealPipeline(techniques, LOCK, 1000, (e) => events.push(e))
  let t = 0
  const hold = (label: ClassLabel, frames = 4) => {
    for (let i = 0; i < frames; i++) p.push(label, 0.95, (t += FRAME))
  }
  const seal = (s: SealId, gapMs = 150) => {
    hold('idle', 2)
    t += gapMs
    hold(s)
  }
  const types = () => events.filter((e) => e.type !== 'lock' && e.type !== 'release').map((e) => e.type)
  return { p, events, hold, seal, types, wait: (ms: number) => p.push('idle', 1, (t += ms)) }
}

const casts = (events: ComboEvent[]) => events.flatMap((e) => (e.type === 'cast' ? [e.technique.id] : []))

describe('ComboStateMachine', () => {
  it('casts a basic seal instantly from an empty buffer', () => {
    const w = weave()
    w.seal('rat')
    expect(casts(w.events)).toEqual(['needle'])
  })

  it('casts a 3-seal technique inside the 2 s window', () => {
    const w = weave()
    w.seal('snake')
    w.seal('tiger', 600)
    w.seal('rat', 600)
    expect(w.types()).toEqual(['progress', 'progress', 'cast'])
    expect(casts(w.events)).toEqual(['cinder_lance'])
  })

  it('fizzles when the next seal is more than 1 s late', () => {
    const w = weave()
    w.seal('snake')
    w.wait(1100)
    expect(w.types()).toEqual(['progress', 'fizzle'])
  })

  it('gapLeft counts the window down from 1 and is 0 once the sequence fizzles', () => {
    const w = weave()
    w.seal('snake')
    const tLock = (w.events.find((e) => e.type === 'progress') as { t: number }).t
    expect(w.p.combo.gapLeft(tLock)).toBe(1)
    expect(w.p.combo.gapLeft(tLock + 500)).toBeCloseTo(0.5)
    w.wait(1100)
    expect(w.p.combo.gapLeft(tLock + 1100)).toBe(0)
  })

  it('a breaking basic seal still casts (input is never eaten)', () => {
    const w = weave()
    w.seal('snake')
    w.seal('rat')
    expect(w.types()).toEqual(['progress', 'break', 'cast'])
    expect(casts(w.events)).toEqual(['needle'])
  })

  it('a breaking weave seal starts a new sequence', () => {
    const w = weave()
    w.seal('snake')
    w.seal('ox')
    const last = w.events.at(-1)
    expect(w.types()).toEqual(['progress', 'break', 'progress'])
    expect(last).toMatchObject({ type: 'progress', seals: ['ox'] })
  })

  it('starts and ends a hold from an empty buffer', () => {
    const w = weave()
    w.seal('dog')
    w.hold('idle', 2)
    const holds = w.events.filter((e) => e.type === 'hold')
    expect(holds).toEqual([
      expect.objectContaining({ active: true, technique: expect.objectContaining({ id: 'gather_chakra' }) }),
      expect.objectContaining({ active: false }),
    ])
  })

  it('a hold seal that finishes a sequence casts it and does not start a hold', () => {
    const w = weave()
    w.seal('ox')
    w.seal('hare')
    w.seal('bird')
    expect(casts(w.events)).toEqual(['tailwind'])
    expect(w.events.some((e) => e.type === 'hold')).toBe(false)
  })

  it('a hold seal that breaks a sequence is dropped, not started (the longer combo wins)', () => {
    const w = weave(loadoutTechniques(['fire', 'water'])) // no Phantom style: Ram -> Dog is not a technique
    w.seal('ram')
    w.seal('dog')
    expect(w.types()).toEqual(['progress', 'break', 'unused'])
    w.wait(1100)
    w.seal('dog') // once the weave is over, Dog charges as usual
    expect(w.events.filter((e) => e.type === 'hold')).toEqual([expect.objectContaining({ active: true })])
  })

  it('lists legal next seals for ghost stamps', () => {
    const w = weave()
    w.seal('ox')
    expect(new Set(w.p.combo.nextSeals())).toEqual(new Set(['hare', 'rat', 'monkey', 'dragon']))
  })

  it('only knows the loadout: Ox does nothing for a Fire + Water player', () => {
    const w = weave(loadoutTechniques(['fire', 'water']))
    w.seal('ox')
    expect(w.types()).toEqual(['unused'])
  })

  it('casts a 5-seal ultimate', () => {
    const w = weave()
    for (const s of ['boar', 'snake', 'dragon', 'ox', 'horse'] as const) w.seal(s, 500)
    expect(casts(w.events)).toEqual(['mountains_verdict'])
  })
})

describe('buildTrie', () => {
  const t = (id: string, seals: SealId[]) => ({ ...skills.techniques[0], id, seals })

  it('rejects a technique that is a prefix of another', () => {
    expect(() => buildTrie([t('a', ['ox']), t('b', ['ox', 'rat'])])).toThrow(/prefix/)
    expect(() => buildTrie([t('b', ['ox', 'rat']), t('a', ['ox'])])).toThrow(/prefix/)
  })

  it('rejects duplicate sequences', () => {
    expect(() => buildTrie([t('a', ['ox', 'rat']), t('b', ['ox', 'rat'])])).toThrow(/share/)
  })
})
