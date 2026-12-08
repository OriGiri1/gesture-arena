/**
 * Synthesized sound effects (WebAudio, no asset downloads): a taiko hit for a seal lock,
 * a whoosh for launches, a thump for impacts, a bright chime for parries, a gong for KO. Each VFX
 * archetype adds its own layer on release and on impact, so a fireball and a boulder sound different.
 * The context starts on the first user gesture, as browsers require.
 */
let ctx: AudioContext | null = null
let master: GainNode | null = null
let noise: AudioBuffer | null = null
let muted = false

type Archetype = import('../../shared/skills').Archetype

function audio(): AudioContext | null {
  if (muted) return null
  if (!ctx) {
    ctx = new AudioContext()
    master = ctx.createGain()
    master.gain.value = 0.5
    master.connect(ctx.destination)
    noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
    const d = noise.getChannelData(0)
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1
  }
  if (ctx.state === 'suspended') void ctx.resume()
  return ctx
}

export function setMuted(m: boolean) {
  muted = m
  if (m) void ctx?.suspend()
}

function env(c: AudioContext, peak: number, attack: number, decay: number): GainNode {
  const g = c.createGain()
  const t = c.currentTime
  g.gain.setValueAtTime(0.0001, t)
  g.gain.exponentialRampToValueAtTime(peak, t + attack)
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay)
  g.connect(master!)
  return g
}

function tone(freqFrom: number, freqTo: number, dur: number, peak: number, type: OscillatorType = 'sine') {
  const c = audio()
  if (!c) return
  const o = c.createOscillator()
  o.type = type
  o.frequency.setValueAtTime(freqFrom, c.currentTime)
  o.frequency.exponentialRampToValueAtTime(freqTo, c.currentTime + dur)
  o.connect(env(c, peak, 0.005, dur))
  o.start()
  o.stop(c.currentTime + dur + 0.05)
}

function hiss(freq: number, q: number, dur: number, peak: number, sweepTo?: number) {
  const c = audio()
  if (!c || !noise) return
  const src = c.createBufferSource()
  src.buffer = noise
  const f = c.createBiquadFilter()
  f.type = 'bandpass'
  f.Q.value = q
  f.frequency.setValueAtTime(freq, c.currentTime)
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, c.currentTime + dur)
  src.connect(f).connect(env(c, peak, 0.01, dur))
  src.start()
  src.stop(c.currentTime + dur + 0.05)
}

export const sfx = {
  lock() {
    tone(180, 70, 0.18, 0.9)
    hiss(1200, 1.5, 0.05, 0.25)
  },
  cast(ultimate: boolean) {
    if (ultimate) {
      tone(110, 55, 0.9, 0.8, 'triangle')
      hiss(300, 0.7, 0.9, 0.4, 2400)
    } else {
      hiss(600, 0.9, 0.25, 0.35, 3000)
    }
  },
  impact(heavy: boolean, arch?: Archetype) {
    tone(heavy ? 90 : 140, 40, heavy ? 0.35 : 0.2, heavy ? 1 : 0.7)
    hiss(heavy ? 500 : 900, 0.8, heavy ? 0.3 : 0.15, heavy ? 0.6 : 0.4)
    if (arch) IMPACT[arch]()
  },
  /** The moment a shot leaves the hand. */
  release(arch: Archetype | undefined, ultimate: boolean) {
    if (arch) RELEASE[arch](ultimate ? 1.6 : 1)
  },
  block() {
    tone(420, 300, 0.12, 0.35, 'square')
  },
  parry() {
    tone(1320, 1760, 0.25, 0.4, 'triangle')
    tone(1980, 2640, 0.3, 0.25)
  },
  fizzle() {
    hiss(2500, 4, 0.2, 0.2, 600)
  },
  ko(win: boolean) {
    tone(win ? 98 : 73, win ? 49 : 36, 2.2, 0.9, 'triangle')
    tone(win ? 147 : 110, win ? 73 : 55, 2.4, 0.4)
  },
}

const RELEASE: Record<Archetype, (k: number) => void> = {
  needle: (k) => hiss(4200, 3, 0.09, 0.22 * k, 1800),
  ring: (k) => (tone(210, 70, 0.22, 0.55 * k), hiss(420, 0.8, 0.2, 0.3 * k)),
  flame: (k) => (hiss(700, 0.6, 0.45 * k, 0.35 * k, 220), tone(160, 90, 0.3, 0.25 * k, 'sawtooth')),
  lance: (k) => hiss(380, 1.2, 0.32, 0.4 * k, 4200),
  crescent: (k) => hiss(2400, 2.2, 0.25, 0.35 * k, 520),
  bolt: (k) => (tone(1400, 180, 0.14, 0.22 * k, 'square'), hiss(5200, 1.5, 0.12, 0.3 * k)),
  rock: (k) => (tone(72, 40, 0.4, 0.75 * k, 'triangle'), hiss(260, 0.7, 0.3, 0.3 * k)),
  spikes: (k) => (tone(55, 35, 0.6, 0.8 * k, 'triangle'), hiss(180, 0.6, 0.6, 0.4 * k)),
  water: (k) => (tone(380, 900, 0.16, 0.3 * k), hiss(900, 2.5, 0.3, 0.3 * k, 420)),
}

const IMPACT: Record<Archetype, () => void> = {
  needle: () => tone(1900, 900, 0.06, 0.25, 'triangle'),
  ring: () => hiss(300, 0.5, 0.35, 0.45, 90),
  flame: () => hiss(1500, 0.5, 0.6, 0.35, 300),
  lance: () => hiss(3000, 1, 0.2, 0.35, 900),
  crescent: () => (hiss(3600, 3, 0.08, 0.35), hiss(2600, 3, 0.1, 0.3)),
  bolt: () => (tone(900, 120, 0.18, 0.3, 'square'), hiss(6000, 1, 0.25, 0.3, 1500)),
  rock: () => (tone(55, 30, 0.5, 0.8, 'triangle'), hiss(220, 0.5, 0.5, 0.45, 80)),
  spikes: () => (tone(80, 40, 0.3, 0.6, 'triangle'), hiss(700, 0.8, 0.4, 0.4, 200)),
  water: () => (hiss(1300, 0.8, 0.45, 0.4, 500), tone(600, 1400, 0.1, 0.15)),
}
