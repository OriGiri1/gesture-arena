import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cameraErrorMessage, type HandTracker, type TrackerFrame } from '../cv/handTracker'
import { blockCursor, getCamera } from '../cv/sharedCamera'
import { Link } from '../ui/nav'
import { FEATURE_DIM, type Hand } from '../cv/landmarkNormalizer'
import { SealPipeline, type ComboEvent } from '../cv/comboStateMachine'
import { classifier, modelError, readHands } from '../cv/sealReader'
import { DEAD_ZONE, splitHands } from '../cv/splitHands'
import { MotionReader } from '../cv/motionReader'
import { drawCameraFrame } from '../ui/cameraCanvas'
import type { HoldKind, Slot } from '../game/sim/combat'
import type { Difficulty } from '../game/ai/bossFsm'
import { bossDriver, type Driver } from '../game/drivers'
import { ArenaRenderer } from '../game/render/ArenaRenderer'
import { sfx } from '../game/audio/sfx'
import { loadoutTechniques, scrollById, sealById, skills, type NatureId, type Scroll, type SealId, type StyleId, type Technique } from '../shared/skills'
import { SealFigure } from '../ui/SealFigure'
import { SealGuideDialog } from '../ui/SealGuide'

const NO_MODEL = modelError || 'No seal model yet. Record seals in the trainer and run train.py, or fight with the keyboard.'

// Layout-independent physical keys, in zodiac order across three rows. Local 2P gives the right
// player the same grid on the right side of the keyboard.
const ZODIAC: SealId[] = ['rat', 'ox', 'tiger', 'hare', 'dragon', 'snake', 'horse', 'ram', 'monkey', 'bird', 'dog', 'boar']
const KEYS_LEFT = 'KeyQ KeyW KeyE KeyR KeyA KeyS KeyD KeyF KeyZ KeyX KeyC KeyV'.split(' ')
const KEYS_RIGHT = 'KeyU KeyI KeyO KeyP KeyJ KeyK KeyL Semicolon KeyM Comma Period Slash'.split(' ')
const keyMap = (codes: string[]) => new Map(codes.map((c, i) => [c, ZODIAC[i]]))
const HOLD_KIND: Record<string, HoldKind> = { gather_chakra: 'charge', wing_guard: 'guard' }
const REJECT_TEXT: Record<string, string> = {
  chakra: 'Not enough chakra', cooldown: 'Still cooling down', silenced: 'Silenced', hold: 'Not now', airborne: 'In the air',
  seal_order: 'Seals not seen in order', seal_timing: 'Seals too fast to count',
}

export interface Setup {
  natures: NatureId[]
  style: StyleId | null
  difficulty: Difficulty
  camera: boolean
}

/** Everything a Fight needs besides the tracker. natures2 makes it Local 2P (a second seat). */
export interface FightSetup {
  natures: NatureId[]
  natures2?: NatureId[]
  camera: boolean
  names: Record<Slot, string>
  makeDriver: () => Driver
  /** Display x where the (single) player's hands rest, from Calibrate. */
  rest?: number
  /** For the seal guide; the driver's battle carries the real thing. */
  styles?: Partial<Record<Slot, StyleId | null>>
}

export interface Result {
  /** Heading on the result card, e.g. "Victory" or "Left player wins". */
  title: string
  won: boolean
  draw: boolean
  seconds: number
  locks: number
  casts: number
  dealt: number
  taken: number
  fastestWeaveMs: number | null
}

const loadoutSeals = (natures: readonly NatureId[], style?: StyleId | null) => [...new Set(loadoutTechniques(natures, style).flatMap((t) => t.seals))]

/** Three different Scrolls the run doesn't have yet (fewer once most are taken). */
function offerScrolls(have: readonly string[]): Scroll[] {
  const pool = skills.scrolls.filter((s) => !have.includes(s.id))
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
  }
  return pool.slice(0, 3)
}

export default function Battle() {
  const [setup, setSetup] = useState<Setup | null>(null)
  /** Scrolls picked this run (PvE only). A loss or a new loadout starts a new run. */
  const [scrolls, setScrolls] = useState<string[]>([])
  const [rest, setRest] = useState<number | undefined>()
  const fight = useMemo<FightSetup | null>(
    () =>
      setup && {
        natures: setup.natures,
        camera: setup.camera,
        names: { p1: 'You', p2: 'Ink Oni' },
        makeDriver: () => bossDriver(setup.natures, setup.difficulty, setup.style, scrolls),
        rest,
        styles: { p1: setup.style },
      },
    [setup, scrolls, rest],
  )
  const [calibrated, setCalibrated] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [round, setRound] = useState(0)
  const offer = useMemo(() => (result?.won ? offerScrolls(scrolls) : []), [result, scrolls])
  const onCalibrated = useCallback((r?: number) => {
    setRest(r)
    setCalibrated(true)
  }, [])
  const again = (picked?: string) => {
    setScrolls((s) => (picked ? [...s, picked] : result?.won ? s : []))
    setResult(null)
    setRound((r) => r + 1)
  }

  let page
  if (!setup || !fight) page = <Loadout mode="boss" onStart={setSetup} />
  else if (setup.camera && !calibrated) page = <Calibrate getTracker={getCamera} onReady={onCalibrated} onBack={() => setSetup(null)} />
  else
    page = (
      <div className="relative h-dvh w-full overflow-hidden">
        <Fight key={round} setup={fight} getTracker={getCamera} onEnd={setResult} />
        {result && (
          <Results
            result={result}
            againLabel={result.won ? 'Next bout' : scrolls.length ? 'New run' : 'Fight again'}
            onAgain={() => again()}
            onLoadout={() => {
              setResult(null)
              setScrolls([])
              setSetup(null)
            }}
            scrolls={result.won ? { offer, have: scrolls, onPick: again } : undefined}
          />
        )}
      </div>
    )

  return page
}

// ---------------------------------------------------------------------------------------------

const LOADOUT_TEXT = {
  boss: { title: 'Choose two natures', cta: 'Fight the Ink Oni' },
  left: { title: 'Left player: choose two natures', cta: 'Next: right player' },
  right: { title: 'Right player: choose two natures', cta: 'Start the duel' },
  online: { title: 'Choose two natures', cta: 'Ready' },
}

export function Loadout({ mode, onStart, onBack }: { mode: keyof typeof LOADOUT_TEXT; onStart: (s: Setup) => void; onBack?: () => void }) {
  const [natures, setNatures] = useState<NatureId[]>([])
  const [style, setStyle] = useState<StyleId>('swift')
  const [difficulty, setDifficulty] = useState<Difficulty>('normal')
  const [camera, setCamera] = useState(classifier !== null)
  const [guide, setGuide] = useState(false)

  const toggle = (id: NatureId) =>
    setNatures((n) => (n.includes(id) ? n.filter((x) => x !== id) : n.length < 2 ? [...n, id] : [n[1], id]))

  return (
    <main className="mx-auto flex min-h-dvh max-w-5xl flex-col gap-8 px-6 py-10">
      <header className="flex flex-col gap-2">
        {onBack ? (
          <button type="button" onClick={onBack} className="w-fit text-sm text-nezumi hover:text-washi">
            Back
          </button>
        ) : (
          <Link href="/" className="w-fit text-sm text-nezumi hover:text-washi">
            Back to title
          </Link>
        )}
        <div className="flex flex-wrap items-end gap-4">
          <h1 className="font-display text-4xl font-black">{LOADOUT_TEXT[mode].title}</h1>
          <button type="button" onClick={() => setGuide(true)} className="ml-auto rounded-sm px-4 py-2 ring-1 ring-washi/25 hover:ring-washi/60">
            How to form each seal
          </button>
        </div>
        <p className="max-w-prose text-washi/75">
          Each nature adds four techniques to your basics. Fire beats wind, wind beats lightning, lightning beats earth,
          earth beats water, and water beats fire: an advantaged technique deals a quarter more damage and wins every
          mid-air clash.
        </p>
      </header>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        {skills.natures.map((n) => {
          const on = natures.includes(n.id)
          const techs = skills.techniques.filter((t) => t.set === n.id)
          return (
            <button
              key={n.id}
              type="button"
              aria-pressed={on}
              onClick={() => toggle(n.id)}
              className={`flex flex-col gap-3 rounded-md border-2 bg-sumi-deep/70 p-4 text-left transition ${
                on ? 'border-current' : 'border-washi/10 hover:border-washi/30'
              }`}
              style={{ color: n.color }}
            >
              <span className="flex items-baseline gap-2">
                <span className="font-display text-4xl font-black">{n.kanji}</span>
                <span className="text-lg font-semibold text-washi">{n.name}</span>
              </span>
              <span className="text-xs text-washi/60">Beats {skills.natures.find((x) => x.id === n.beats)!.name.toLowerCase()}</span>
              <ul className="flex flex-col gap-2">
                {techs.map((t) => (
                  <li key={t.id} className="flex flex-col gap-1">
                    <span className={`text-sm ${t.ultimate ? 'text-kinpaku' : 'text-washi'}`}>{t.name}</span>
                    <span className="flex gap-0.5 font-display text-xs text-washi/70" aria-label={t.seals.map((s) => sealById.get(s)!.name).join(', ')}>
                      {t.seals.map((s, i) => (
                        <span key={i} title={sealById.get(s)!.name} className="rounded-sm bg-washi/10 px-1">
                          {sealById.get(s)!.kanji}
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </button>
          )
        })}
      </div>

      <fieldset className="flex flex-col gap-3">
        <legend className="mb-1 text-sm text-washi/70">Style: how you move, plus one movement technique</legend>
        <div className="grid gap-3 sm:grid-cols-3">
          {skills.styles.map((st) => {
            const tech = skills.techniques.find((t) => t.set === st.id)!
            const on = style === st.id
            return (
              <label
                key={st.id}
                className={`flex cursor-pointer flex-col gap-2 rounded-md border-2 bg-sumi-deep/70 p-4 has-focus-visible:outline-2 has-focus-visible:outline-kinpaku ${
                  on ? 'border-kinpaku' : 'border-washi/10 hover:border-washi/30'
                }`}
              >
                <input type="radio" name="style" value={st.id} checked={on} onChange={() => setStyle(st.id)} className="sr-only" />
                <span className="flex items-baseline gap-2">
                  <span className={`font-display text-3xl font-black ${on ? 'text-kinpaku' : 'text-washi/80'}`}>{st.kanji}</span>
                  <span className="text-lg font-semibold">{st.name}</span>
                </span>
                <span className="text-sm text-washi/70">{st.blurb}</span>
                <span className="flex items-center gap-2 text-sm">
                  <span>{tech.name}</span>
                  <span className="flex gap-0.5 font-display text-xs text-washi/70" aria-label={tech.seals.map((s) => sealById.get(s)!.name).join(', ')}>
                    {tech.seals.map((s, i) => (
                      <span key={i} title={sealById.get(s)!.name} className="rounded-sm bg-washi/10 px-1">
                        {sealById.get(s)!.kanji}
                      </span>
                    ))}
                  </span>
                </span>
              </label>
            )
          })}
        </div>
      </fieldset>

      <div className="flex flex-wrap items-end gap-8">
        {mode === 'boss' && (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm text-washi/70">Ink Oni difficulty</legend>
          <div className="flex gap-2">
            {(['easy', 'normal', 'hard'] as const).map((d) => (
              <label key={d} className={`cursor-pointer rounded-sm border px-4 py-2 capitalize has-focus-visible:outline-2 has-focus-visible:outline-kinpaku ${difficulty === d ? 'border-kinpaku text-kinpaku' : 'border-washi/20'}`}>
                <input type="radio" name="difficulty" value={d} checked={difficulty === d} onChange={() => setDifficulty(d)} className="sr-only" />
                {d}
              </label>
            ))}
          </div>
        </fieldset>
        )}

        <label className={`flex items-center gap-3 ${classifier ? 'cursor-pointer' : 'opacity-60'}`}>
          <input type="checkbox" checked={camera} disabled={!classifier} onChange={(e) => setCamera(e.target.checked)} className="size-5 accent-hanko" />
          <span>
            Use the camera for seals
            <span className="block text-sm text-washi/60">{classifier ? 'The keyboard works too.' : NO_MODEL}</span>
          </span>
        </label>

        <button
          type="button"
          disabled={natures.length !== 2}
          onClick={() => onStart({ natures, style, difficulty, camera })}
          className="ml-auto rounded-sm bg-hanko px-8 py-3 text-lg font-semibold text-washi transition enabled:hover:brightness-110 disabled:opacity-40"
        >
          {natures.length === 2 ? LOADOUT_TEXT[mode].cta : `Pick ${2 - natures.length} more`}
        </button>
      </div>

      <SealGuideDialog open={guide} onClose={() => setGuide(false)} highlight={natures.length ? loadoutSeals(natures, style) : []} />
    </main>
  )
}

// ---------------------------------------------------------------------------------------------

interface Check {
  ok: boolean
  label: string
  fix: string
}

// Hand size = wrist to middle knuckle over frame height. The bundled model was trained on
// 0.10–0.47 (median 0.27); stay inside that with a margin.
const MIN_SCALE = 0.12
const MAX_SCALE = 0.45
const MIN_LUMA = 55
const HOLD_MS = 1500

/** Pre-fight camera check: light, both hands, distance, framing. Continues by itself once all pass. */
/** Pre-fight camera check. onReady gets where the hands rested (display x), which becomes "stand still". */
export function Calibrate({ getTracker, onReady, onBack }: { getTracker: () => Promise<HandTracker>; onReady: (rest?: number) => void; onBack: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [checks, setChecks] = useState<Check[] | null>(null)
  const [hold, setHold] = useState(0)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let stop: (() => void) | null = null
    let disposed = false
    const probe = document.createElement('canvas')
    probe.width = 32
    probe.height = 24
    const pctx = probe.getContext('2d', { willReadFrequently: true })!
    let luma = 255
    let frames = 0
    let okSince = 0
    let restSum = 0
    let restN = 0
    let lastUi = 0
    let done = false

    getTracker()
      .then((tracker) => {
        if (disposed) return
        setError('')
        stop = tracker.start((f: TrackerFrame) => {
          const canvas = canvasRef.current
          if (!canvas || done) return
          drawCameraFrame(canvas, tracker.video, f)

          if (frames++ % 15 === 0) {
            pctx.drawImage(tracker.video, 0, 0, 32, 24)
            const px = pctx.getImageData(0, 0, 32, 24).data
            let sum = 0
            for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]
            luma = sum / (px.length / 4)
          }

          const hands = f.result.landmarks
          const aspect = f.width / f.height
          let scale = 0
          let inside = hands.length > 0
          for (const h of hands) {
            scale += Math.hypot((h[9].x - h[0].x) * aspect, h[9].y - h[0].y) / hands.length
            for (const p of h) if (p.x < 0.02 || p.x > 0.98 || p.y < 0.02 || p.y > 0.98) inside = false
          }

          const list: Check[] = [
            { ok: luma >= MIN_LUMA, label: 'Light', fix: 'Too dark. Face a lamp or a window.' },
            { ok: hands.length >= 2, label: 'Both hands', fix: hands.length ? 'Raise your other hand too.' : 'Raise both hands in front of you.' },
            {
              ok: hands.length > 0 && scale >= MIN_SCALE && scale <= MAX_SCALE,
              label: 'Distance',
              fix: hands.length === 0 ? 'Waiting for your hands.' : scale > MAX_SCALE ? 'Step back about half a metre.' : 'Come a little closer.',
            },
            { ok: inside, label: 'Framing', fix: 'Keep your whole hands inside the picture.' },
          ]
          const allOk = list.every((c) => c.ok)
          if (!allOk) {
            okSince = 0
            restSum = restN = 0
          } else {
            if (!okSince) okSince = f.t
            for (const h of hands) restSum += 1 - h[9].x // display x of the middle knuckle, as MotionReader reads it
            restN += hands.length
          }
          const held = okSince ? Math.min(1, (f.t - okSince) / HOLD_MS) : 0
          if (held >= 1) {
            done = true
            onReady(restN ? restSum / restN : undefined)
            return
          }
          if (f.t - lastUi > 150) {
            lastUi = f.t
            setChecks(list)
            setHold(held)
          }
        })
      })
      .catch((e: unknown) => !disposed && setError(cameraErrorMessage(e)))

    return () => {
      disposed = true
      stop?.()
    }
  }, [getTracker, onReady, attempt])

  return (
    <main className="mx-auto grid min-h-dvh max-w-6xl content-center gap-8 px-6 py-10 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="relative aspect-[4/3] overflow-hidden rounded-md bg-sumi-deep ring-1 ring-washi/10">
        <canvas ref={canvasRef} className="absolute inset-0 h-full w-full -scale-x-100 object-cover" />
        {!checks && !error && <p className="absolute inset-0 grid place-items-center text-washi/70">Starting camera and hand tracking…</p>}
        {error && (
          <div role="alert" className="absolute inset-0 grid place-items-center p-8 text-center">
            <div className="flex max-w-sm flex-col items-center gap-4">
              <p>{error}</p>
              <button type="button" onClick={() => setAttempt((a) => a + 1)} className="rounded-sm bg-hanko px-5 py-2 font-medium">
                Retry
              </button>
            </div>
          </div>
        )}
      </div>

      <section aria-labelledby="cal-title" className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <h1 id="cal-title" className="font-display text-3xl font-black">Prepare the paper</h1>
          <p className="text-washi/75">
            Stand where you'll fight and raise both hands where they feel natural: that spot is &ldquo;stand still&rdquo;. Move your hands
            sideways from it to walk, flick them up to jump or sideways to dash. The fight starts once everything below holds for a moment.
          </p>
          <p className="text-sm text-nezumi">Video stays on this device.</p>
        </div>
        <ul className="flex flex-col gap-3" aria-live="polite">
          {(checks ?? []).map((c) => (
            <li key={c.label} className="flex items-start gap-3">
              <span aria-hidden className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-sm font-display text-sm font-bold ${c.ok ? 'bg-rokusho' : 'bg-washi/10'}`}>
                {c.ok ? '良' : ''}
              </span>
              <span>
                <span className="font-semibold">{c.label}</span>
                <span className="sr-only">{c.ok ? ': ready' : ': '}</span>
                {!c.ok && <span className="block text-sm text-kinpaku">{c.fix}</span>}
              </span>
            </li>
          ))}
        </ul>
        <div className="h-1.5 rounded-full bg-sumi-deep" aria-hidden>
          <div className="h-full rounded-full bg-kinpaku" style={{ width: `${hold * 100}%` }} />
        </div>
        <div className="flex gap-3">
          <button type="button" onClick={onBack} className="rounded-sm px-4 py-2 ring-1 ring-washi/25 hover:ring-washi/60">
            Back
          </button>
          <button type="button" onClick={() => onReady()} disabled={!checks} className="ml-auto rounded-sm px-4 py-2 text-washi/80 ring-1 ring-washi/25 hover:ring-washi/60 disabled:opacity-40">
            Start anyway
          </button>
        </div>
      </section>
    </main>
  )
}

// ---------------------------------------------------------------------------------------------

export function Fight({ setup, getTracker, onEnd }: { setup: FightSetup; getTracker: () => Promise<HandTracker>; onEnd: (r: Result) => void }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const pausedRef = useRef(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [guide, setGuide] = useState(false)
  const [next, setNext] = useState<SealId[]>([])
  const [moves, setMoves] = useState<MoveState[][]>([])
  const two = !!setup.natures2

  const releaseCursorRef = useRef<() => void>(() => undefined)
  const toggleGuide = useCallback((open: boolean) => {
    pausedRef.current = open
    setGuide(open)
    if (open) releaseCursorRef.current()
    else releaseCursorRef.current = blockCursor()
  }, [])

  useEffect(() => {
    let disposed = false
    let renderer: ArenaRenderer | null = null
    let stopTracker: (() => void) | null = null
    const cleanups: (() => void)[] = [() => releaseCursorRef.current()]
    releaseCursorRef.current = blockCursor()

    const d = setup.makeDriver()
    cleanups.push(() => d.dispose())
    const b = d.battle
    const stats: Result = { title: '', won: false, draw: false, seconds: 0, locks: 0, casts: 0, dealt: 0, taken: 0, fastestWeaveMs: null }
    let weaveStart = 0
    let pendingWeaveMs: number | null = null
    const hint = setup.camera && !two

    d.onReject = (slot, why) => {
      sfx.fizzle()
      if (slot === 'p1') pendingWeaveMs = null
      const text = REJECT_TEXT[why]
      if (text) renderer?.notice(slot, text)
    }

    // One seat per player at this machine: its own seal pipeline and key grid.
    // Display-x region of each seat's hands (the picture is mirrored) and which way is "forward" there.
    const region = (slot: Slot): [number, number] =>
      !two ? [0, 1] : slot === 'p1' ? [0, 0.5 - DEAD_ZONE / 2] : [0.5 + DEAD_ZONE / 2, 1]
    const seat = (slot: Slot, natures: NatureId[], codes: string[]) => {
      const onCombo = (e: ComboEvent) => {
        if (b.winner !== null) return
        switch (e.type) {
          case 'lock':
            if (slot === 'p1') stats.locks++
            sfx.lock()
            d.seal(slot, e.seal)
            break
          case 'progress':
            if (slot === 'p1' && e.seals.length === 1) weaveStart = e.t
            if (slot === 'p1' && hint) setNext(e.next.slice(0, 3))
            break
          case 'cast':
            if (slot === 'p1') {
              if (hint) setNext([])
              pendingWeaveMs = e.seals.length > 1 ? e.t - weaveStart : null
            }
            d.cast(slot, e.technique.id)
            break
          case 'hold':
            d.hold(slot, HOLD_KIND[e.technique.id], e.active)
            break
          case 'fizzle':
          case 'break':
            if (slot === 'p1' && hint) setNext([])
            sfx.fizzle()
            break
          default:
            break
        }
      }
      const me = b.fighters[slot]
      const techs = loadoutTechniques(natures, me.style)
      const pipeline = new SealPipeline(techs, skills.lock, skills.lock.interSealGapMs + me.mods.gapMs, onCombo)
      const motion = new MotionReader(region(slot), slot === 'p1' ? 1 : -1, two ? undefined : setup.rest)
      return { slot, techs, keys: keyMap(codes), pipeline, onCombo, feats: new Float32Array(FEATURE_DIM), motion, move: 0 as -1 | 0 | 1 }
    }
    const seats = [seat('p1', setup.natures, KEYS_LEFT)]
    if (setup.natures2) seats.push(seat('p2', setup.natures2, KEYS_RIGHT))

    // Keyboard movement for the left seat: arrows walk (Shift + arrow dashes), Space or Up jumps.
    // shortcut: the right seat in keyboard-only Local 2P has no movement keys; it moves by hand position.
    const arrows = new Set<string>()
    const walkKeys = () => d.move('p1', arrows.has('ArrowRight') ? 1 : arrows.has('ArrowLeft') ? -1 : 0)
    const moveKey = (e: KeyboardEvent): boolean => {
      if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        if (e.shiftKey && !e.repeat) d.dash('p1', e.code === 'ArrowRight' ? 1 : -1)
        arrows.add(e.code)
        walkKeys()
        return true
      }
      if ((e.code === 'Space' || e.code === 'ArrowUp') && !e.repeat) {
        d.jump('p1')
        return true
      }
      return false
    }

    // Keyboard seals: a key press is an instant lock, release ends a hold. H opens the guide and pauses.
    const down = (e: KeyboardEvent) => {
      if (e.code === 'KeyH' && !e.repeat) return toggleGuide(!pausedRef.current)
      if (!pausedRef.current && !e.ctrlKey && !e.metaKey && !e.altKey && moveKey(e)) return e.preventDefault()
      const s = seats.find((x) => x.keys.has(e.code))
      if (!s || e.repeat || e.ctrlKey || e.metaKey || e.altKey || pausedRef.current) return
      e.preventDefault()
      const seal = s.keys.get(e.code)!
      const t = performance.now()
      s.onCombo({ type: 'lock', seal, t })
      s.pipeline.combo.onLock(seal, t, s.onCombo)
    }
    const up = (e: KeyboardEvent) => {
      if (arrows.delete(e.code)) walkKeys()
      const s = seats.find((x) => x.keys.has(e.code))
      if (s) s.pipeline.combo.onRelease(s.keys.get(e.code)!, performance.now(), s.onCombo)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    cleanups.push(() => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    })

    const start = async () => {
      let video: HTMLVideoElement | null = null
      if (setup.camera && classifier) {
        const tracker = await getTracker()
        if (disposed) return
        video = tracker.video
        if (two) {
          await tracker.setNumHands(4)
          cleanups.push(() => void tracker.setNumHands(2))
        }
        stopTracker = tracker.start((f) => {
          if (pausedRef.current) return
          const hands = f.result.landmarks as Hand[]
          const sides = two ? splitHands(hands) : [hands]
          seats.forEach((s, i) => {
            // Where the hand is moves the fighter; its shape casts. A flick blurs the pose, so it reads as idle.
            const m = s.motion.update(sides[i], f.t)
            if (m.fast) s.pipeline.push('idle', 1, f.t)
            else readHands(sides[i], f, s.feats, s.pipeline)
            if (m.move !== s.move) d.move(s.slot, (s.move = m.move))
            if (m.dash) d.dash(s.slot, m.dash)
            if (m.jump) d.jump(s.slot)
          })
          renderer?.setHands(hands, f.width, f.height)
        })
      }
      const r = await ArenaRenderer.create(hostRef.current!, {
        video,
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        names: setup.names,
        split: two && !!video,
      })
      if (disposed) return r.destroy()
      renderer = r
      setLoading(false)

      let endAt = 0
      let lastMoves = 0
      r.app.ticker.add((tk) => {
        const now = performance.now()
        const dt = Math.min(100, tk.deltaMS)
        // Ultimate cut-ins run the fight at half speed for a beat (local sims only; online follows the server).
        const sdt = now < r.slowUntil ? dt * 0.5 : dt
        d.update(now, sdt, now < r.hitStopUntil || pausedRef.current)
        for (const e of b.events) {
          r.onEvent(e, b)
          if (e.type === 'cast') {
            sfx.cast(!!e.tech.ultimate)
            if (e.slot === 'p1') {
              stats.casts++
              if (pendingWeaveMs !== null) stats.fastestWeaveMs = Math.min(stats.fastestWeaveMs ?? Infinity, pendingWeaveMs)
              pendingWeaveMs = null
            }
          } else if (e.type === 'launch' && e.shot.hit === 0) sfx.release(e.shot.tech.vfx, !!e.shot.tech.ultimate)
          else if (e.type === 'parry') sfx.parry()
          else if (e.type === 'hit') {
            if (e.target === 'p2') stats.dealt += e.damage
            else stats.taken += e.damage
            if (e.block === 'none' || e.block === 'pierce') sfx.impact(e.damage >= 14 || !!e.shot.tech.ultimate, e.shot.tech.vfx)
            else sfx.block()
          } else if (e.type === 'burn') {
            if (e.slot === 'p2') stats.dealt += e.damage
            else stats.taken += e.damage
          } else if (e.type === 'ko') {
            sfx.ko(e.winner === 'p1' || two)
            endAt = now + 1800
          }
        }
        b.events.length = 0

        if (!setup.camera) for (const s of seats) s.pipeline.combo.tick(now, s.onCombo) // camera frames tick it otherwise
        const p1 = seats[0].pipeline
        const seq = p1.combo.sequence
        r.setPlayerStrip(seq, seq.length ? p1.combo.nextSeals() : [], p1.debouncer.progress, p1.debouncer.pending)
        r.setOpponentStrip(d.opponentStrip(now) ?? seats[1]?.pipeline.combo.sequence ?? [])
        r.render(b, sdt)
        if (now - lastMoves > 100) {
          lastMoves = now
          setMoves(seats.map(({ slot, techs }) => {
            const f = b.fighters[slot]
            return techs.map((tech) => ({ tech, leftMs: Math.max(0, (f.cooldowns.get(tech.id) ?? 0) - b.t), short: f.chakra < tech.chakra }))
          }))
        }

        if (endAt && now >= endAt) {
          endAt = 0
          releaseCursorRef.current()
          const w = b.winner
          const title = w === 'draw' ? 'Draw' : two ? `${setup.names[w!]} wins` : w === 'p1' ? 'Victory' : 'Defeat'
          onEnd({ ...stats, title, won: w === 'p1' || (two && w !== 'draw'), draw: w === 'draw', seconds: b.t / 1000 })
        }
      })
    }

    start().catch((err) => {
      if (!disposed) setError(setup.camera ? cameraErrorMessage(err) : String(err))
    })

    return () => {
      disposed = true
      for (const c of cleanups) c()
      stopTracker?.()
      renderer?.destroy()
    }
  }, [setup, two, getTracker, onEnd, toggleGuide])

  return (
    <>
      <div ref={hostRef} className="absolute inset-0" />
      {loading && !error && (
        <p className="absolute inset-0 grid place-items-center text-washi/70">{setup.camera ? 'Starting camera and hand tracking…' : 'Preparing the arena…'}</p>
      )}
      {error && (
        <div className="absolute inset-0 grid place-items-center p-6">
          <div className="flex max-w-md flex-col gap-4 rounded-md bg-sumi-deep p-6">
            <p>{error}</p>
            <Link href="/" className="w-fit rounded-sm bg-hanko px-5 py-2 font-medium">
              Back to title
            </Link>
          </div>
        </div>
      )}
      <button
        type="button"
        onClick={() => toggleGuide(true)}
        className="absolute top-4 left-1/2 -translate-x-1/2 rounded-sm bg-sumi-deep/70 px-3 py-1.5 text-sm text-washi/75 ring-1 ring-washi/15 hover:text-washi"
      >
        Seal guide <kbd className="font-sans text-washi/50">H</kbd>
      </button>
      {moves[0] && <MoveList moves={moves[0]} className="left-10" />}
      {moves[1] && <MoveList moves={moves[1]} className="right-10" />}
      {next.length > 0 && <NextSeals seals={next} />}
      {!setup.camera && <KeyLegend codes={KEYS_LEFT} className={two ? 'left-4' : 'left-1/2 -translate-x-1/2'} />}
      {!setup.camera && two && <KeyLegend codes={KEYS_RIGHT} className="right-4" />}
      <SealGuideDialog open={guide} onClose={() => toggleGuide(false)} highlight={[...new Set([...loadoutSeals(setup.natures, setup.styles?.p1), ...(setup.natures2 ? loadoutSeals(setup.natures2, setup.styles?.p2) : [])])]} />
    </>
  )
}

/** Mid-weave hint: what the seals that legally come next look like. */
function NextSeals({ seals }: { seals: readonly SealId[] }) {
  return (
    <aside aria-label="Next seal" className="pointer-events-none absolute top-1/2 left-[20rem] flex -translate-y-1/2 flex-col gap-2">
      <span className="text-xs text-washi/60">Next</span>
      {seals.map((s) => (
        <span key={s} className="flex w-24 flex-col items-center gap-1 rounded-md bg-sumi-deep/75 p-1.5">
          <SealFigure seal={s} className="w-full" />
          <span className="text-xs">
            <span className="font-display text-hanko">{sealById.get(s)!.kanji}</span> {sealById.get(s)!.name}
          </span>
        </span>
      ))}
    </aside>
  )
}

interface MoveState {
  tech: Technique
  leftMs: number
  short: boolean
}

/** The loadout's techniques under the HP bars: seals, then Ready, a cooldown countdown, or the chakra still missing. */
function MoveList({ moves, className }: { moves: readonly MoveState[]; className: string }) {
  return (
    <ul aria-label="Techniques" className={`pointer-events-none absolute top-24 flex w-64 flex-col gap-px text-[11px] leading-4 ${className}`}>
      {moves.map(({ tech, leftMs, short }) => (
        <li key={tech.id} className={`flex items-center gap-2 rounded-sm bg-sumi-deep/60 px-1.5 py-px whitespace-nowrap ${leftMs > 0 || short ? 'opacity-45' : ''}`}>
          <span className="shrink-0 font-display text-hanko">{tech.seals.map((s) => sealById.get(s)!.kanji).join('')}</span>
          <span className="min-w-0 truncate">{tech.name}</span>
          {tech.delivery === 'hold' && <span className="text-washi/50">hold</span>}
          <span className="ml-auto shrink-0 font-semibold tabular-nums">
            {leftMs > 0 ? `${(leftMs / 1000).toFixed(1)} s` : short ? <span className="text-kinpaku">{tech.chakra} chakra</span> : <span className="text-rokusho">Ready</span>}
          </span>
        </li>
      ))}
    </ul>
  )
}

function KeyLegend({ codes, className }: { codes: string[]; className: string }) {
  const label = (code: string) => (code.startsWith('Key') ? code.slice(3) : { Semicolon: ';', Comma: ',', Period: '.', Slash: '/' }[code])
  return (
    <div className={`pointer-events-none absolute bottom-3 hidden grid-cols-4 gap-1 text-xs text-washi/55 md:grid ${className}`} aria-label="Keyboard seals">
      {codes.map((code, i) => (
        <span key={code} className="flex items-center gap-1 rounded-sm bg-sumi-deep/70 px-1.5 py-0.5">
          <kbd className="font-sans font-semibold text-washi/80">{label(code)}</kbd>
          <span className="font-display">{sealById.get(ZODIAC[i])!.kanji}</span>
          <span>{sealById.get(ZODIAC[i])!.name}</span>
        </span>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------------------------

export function Results({
  result,
  onAgain,
  onLoadout,
  againLabel = 'Fight again',
  loadoutLabel = 'Change natures',
  scrolls,
}: {
  result: Result
  onAgain: () => void
  onLoadout: () => void
  againLabel?: string
  loadoutLabel?: string
  /** PvE: after a win, pick one Scroll for the rest of the run (or skip with onAgain). */
  scrolls?: { offer: Scroll[]; have: string[]; onPick: (id: string) => void }
}) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const stamp = result.draw ? '分' : result.won ? '勝' : '敗'
  const rows: [string, string][] = [
    ['Seals locked', String(result.locks)],
    ['Techniques cast', String(result.casts)],
    ['Damage dealt', result.dealt.toFixed(0)],
    ['Damage taken', result.taken.toFixed(0)],
    ['Fastest weave', result.fastestWeaveMs === null ? 'None' : `${(result.fastestWeaveMs / 1000).toFixed(2)} s`],
    ['Fight length', `${result.seconds.toFixed(0)} s`],
  ]
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="result-title" className="absolute inset-0 grid place-items-center bg-sumi-deep/70 p-6">
      <div className="flex w-full max-w-md flex-col items-center gap-6 rounded-md bg-sumi p-8 shadow-2xl">
        <span className={`stamp-in grid size-28 place-items-center rounded-md font-display text-7xl font-black text-washi ${result.won ? 'bg-hanko' : 'bg-nezumi'}`}>
          {stamp}
        </span>
        <h2 id="result-title" className="font-display text-3xl font-black">
          {result.title}
        </h2>
        <dl className="grid w-full grid-cols-2 gap-x-6 gap-y-2">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-washi/65">{k}</dt>
              <dd className="text-right font-semibold tabular-nums">{v}</dd>
            </div>
          ))}
        </dl>
        {scrolls && scrolls.offer.length > 0 && (
          <section aria-labelledby="scroll-title" className="flex w-full flex-col gap-3">
            <h3 id="scroll-title" className="text-sm text-washi/70">Take a scroll for this run</h3>
            <div className="grid grid-cols-3 gap-2">
              {scrolls.offer.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => scrolls.onPick(s.id)}
                  className="flex flex-col items-center gap-1 rounded-sm border border-kinpaku/40 p-3 text-center transition hover:border-kinpaku hover:bg-kinpaku/10"
                >
                  <span className="font-display text-2xl font-black text-kinpaku">{s.kanji}</span>
                  <span className="text-sm font-semibold">{s.name}</span>
                  <span className="text-xs text-washi/65">{s.text}</span>
                </button>
              ))}
            </div>
            {scrolls.have.length > 0 && (
              <p className="text-xs text-washi/55">Carrying: {scrolls.have.map((id) => scrollById.get(id)!.name).join(', ')}</p>
            )}
          </section>
        )}
        <div className="flex w-full gap-3">
          <button ref={ref} type="button" onClick={onAgain} className="flex-1 rounded-sm bg-hanko px-4 py-3 font-semibold transition hover:brightness-110">
            {againLabel}
          </button>
          <button type="button" onClick={onLoadout} className="flex-1 rounded-sm border border-washi/25 px-4 py-3 transition hover:border-washi/60">
            {loadoutLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
