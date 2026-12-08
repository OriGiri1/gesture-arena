import { useCallback, useEffect, useRef, useState } from 'react'
import { cameraErrorMessage } from '../cv/handTracker'
import { blockCursor, getCamera } from '../cv/sharedCamera'
import { Link } from '../ui/nav'
import { FEATURE_DIM } from '../cv/landmarkNormalizer'
import { SealPipeline, type ComboEvent } from '../cv/comboStateMachine'
import { classifier, modelError, readFrame } from '../cv/sealReader'
import { sealById, skills, type SealId, type Technique } from '../shared/skills'
import { SealFigure } from '../ui/SealFigure'
import { drawCameraFrame } from '../ui/cameraCanvas'
import { sfx } from '../game/audio/sfx'

type Mode = 'seals' | 'weaves'
type CamStatus = { kind: 'off' } | { kind: 'loading' } | { kind: 'ready' } | { kind: 'error'; message: string }

const DRILLS = skills.techniques.filter((t) => t.delivery !== 'hold')
const SET_ORDER = ['basic', 'universal', ...skills.natures.map((n) => n.id)] as const
const setName = (s: string) => (s === 'basic' ? 'Basics' : s === 'universal' ? 'Universal' : skills.natures.find((n) => n.id === s)!.name)

export default function Dojo() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stopRef = useRef<(() => void) | null>(null)
  const sealRef = useRef<SealId>('rat')
  const drillRef = useRef<Technique>(DRILLS.find((t) => t.id === 'cinder_lance')!)
  const startRef = useRef(0)
  const probRef = useRef(0)

  const [cam, setCam] = useState<CamStatus>({ kind: 'off' })
  const [mode, setMode] = useState<Mode>('seals')
  const [seal, setSeal] = useState<SealId>('rat')
  const [match, setMatch] = useState(0)
  const [locks, setLocks] = useState(0)
  const [drill, setDrill] = useState(drillRef.current)
  const [step, setStep] = useState(0)
  const [message, setMessage] = useState('')
  const [best, setBest] = useState<Record<string, number>>({})

  const pickSeal = (s: SealId) => {
    sealRef.current = s
    setSeal(s)
    setLocks(0)
  }
  const pickDrill = (t: Technique) => {
    drillRef.current = t
    setDrill(t)
    setStep(0)
    setMessage('')
  }

  const pipelineRef = useRef<SealPipeline | null>(null)
  if (pipelineRef.current === null) {
    // Every technique, as in the trainer, so any drill can be woven here.
    pipelineRef.current = new SealPipeline(skills.techniques, skills.lock, skills.lock.interSealGapMs, (e: ComboEvent) => {
      const target = drillRef.current
      switch (e.type) {
        case 'lock':
          sfx.lock()
          if (e.seal === sealRef.current) setLocks((n) => n + 1)
          break
        case 'progress': {
          if (e.seals.length === 1) startRef.current = e.t
          const onPath = e.seals.every((s, i) => target.seals[i] === s)
          setStep(onPath ? e.seals.length : 0)
          setMessage(onPath ? '' : `That starts another technique. Begin again with ${sealById.get(target.seals[0])!.name}.`)
          break
        }
        case 'cast':
          setStep(0)
          if (e.technique.id === target.id) {
            const ms = e.seals.length > 1 ? e.t - startRef.current : 0
            sfx.cast(!!target.ultimate)
            setMessage(e.seals.length > 1 ? `Cast in ${(ms / 1000).toFixed(2)} s.` : 'Cast.')
            if (e.seals.length > 1) setBest((b) => ({ ...b, [target.id]: Math.min(b[target.id] ?? Infinity, ms) }))
          } else setMessage(`That was ${e.technique.name}. Try ${target.name} again.`)
          break
        case 'fizzle':
          setStep(0)
          sfx.fizzle()
          setMessage('Too slow: each seal has to follow within one second.')
          break
        case 'break':
          setStep(0)
          sfx.fizzle()
          setMessage('Sequence broken. Start again from the first seal.')
          break
        default:
          break
      }
    })
  }

  const startCamera = useCallback(async () => {
    if (!classifier) return
    setCam({ kind: 'loading' })
    try {
      const tracker = await getCamera()
      const feats = new Float32Array(FEATURE_DIM)
      const pipeline = pipelineRef.current!
      let lastUi = 0
      stopRef.current = tracker.start((f) => {
        readFrame(f, feats, pipeline)
        const idx = classifier!.classes.indexOf(sealRef.current)
        probRef.current = f.result.landmarks.length && idx >= 0 ? classifier!.probs[idx] : 0
        if (canvasRef.current) drawCameraFrame(canvasRef.current, tracker.video, f, pipeline.debouncer.progress, pipeline.combo.gapLeft(f.t))
        if (f.t - lastUi > 100) {
          lastUi = f.t
          setMatch(probRef.current)
        }
      })
      setCam({ kind: 'ready' })
    } catch (err) {
      setCam({ kind: 'error', message: cameraErrorMessage(err) })
    }
  }, [])

  // Practising Dog (a fist) must not press buttons, so the hands-free cursor rests here.
  useEffect(() => {
    const release = blockCursor()
    return () => {
      release()
      stopRef.current?.()
    }
  }, [])

  const info = sealById.get(seal)!
  const nextSeal = drill.seals[Math.min(step, drill.seals.length - 1)]

  return (
    <main className="mx-auto grid max-w-7xl gap-8 p-6 lg:grid-cols-[minmax(0,1fr)_26rem]">
      <section aria-label="Camera" className="flex flex-col gap-4">
        <header className="flex flex-wrap items-baseline gap-4">
          <Link href="/" className="text-sm text-nezumi hover:text-washi">
            Back to title
          </Link>
          <h1 className="font-display text-3xl font-black">Dojo</h1>
          <div role="tablist" aria-label="Practice" className="ml-auto flex gap-1 rounded-sm bg-sumi-deep p-1">
            {(['seals', 'weaves'] as const).map((m) => (
              <button
                key={m}
                role="tab"
                type="button"
                aria-selected={mode === m}
                onClick={() => setMode(m)}
                className={`rounded-sm px-4 py-1.5 text-sm ${mode === m ? 'bg-hanko text-washi' : 'text-washi/70 hover:text-washi'}`}
              >
                {m === 'seals' ? 'Single seals' : 'Weaves'}
              </button>
            ))}
          </div>
        </header>

        <div className="relative aspect-[4/3] overflow-hidden rounded-md bg-sumi-deep ring-1 ring-washi/10">
          <canvas ref={canvasRef} className="absolute inset-0 h-full w-full -scale-x-100 object-cover" />
          {cam.kind !== 'ready' && (
            <div className="absolute inset-0 grid place-items-center p-8 text-center">
              <div className="flex max-w-sm flex-col items-center gap-4">
                {!classifier ? (
                  <p>{modelError || 'No seal model yet. Record seals in the trainer and run train.py; the guide on the right works without one.'}</p>
                ) : cam.kind === 'error' ? (
                  <p role="alert">{cam.message}</p>
                ) : (
                  <p className="text-washi/80">Practice in front of the camera with live feedback. Video stays on this device.</p>
                )}
                {classifier && (
                  <button type="button" onClick={startCamera} disabled={cam.kind === 'loading'} className="rounded-sm bg-hanko px-5 py-2.5 font-medium transition hover:brightness-110 disabled:opacity-60">
                    {cam.kind === 'loading' ? 'Starting camera…' : cam.kind === 'error' ? 'Retry' : 'Start camera'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {mode === 'seals' ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between text-sm">
              <span>
                Match with <span className="font-display text-hanko">{info.kanji}</span> {info.name}
              </span>
              <span className="tabular-nums">{cam.kind === 'ready' ? `${Math.round(match * 100)}%` : 'Camera off'}</span>
            </div>
            <div className="h-3 rounded-full bg-sumi-deep" role="meter" aria-label={`Match with ${info.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(match * 100)}>
              <div className={`h-full rounded-full transition-[width] duration-100 ${match >= skills.lock.minConfidence ? 'bg-kinpaku' : 'bg-nezumi'}`} style={{ width: `${match * 100}%` }} />
            </div>
            <p className="text-sm text-washi/65">
              The bar turns gold at {Math.round(skills.lock.minConfidence * 100)}%. Hold it there for a moment and the seal locks.
            </p>
          </div>
        ) : (
          <p aria-live="polite" className="min-h-6 text-kinpaku">
            {message}
          </p>
        )}
      </section>

      {mode === 'seals' ? (
        <aside className="flex flex-col gap-5">
          <div className="grid grid-cols-6 gap-1.5">
            {skills.seals.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={s.id === seal}
                aria-label={s.name}
                title={s.name}
                onClick={() => pickSeal(s.id)}
                className={`grid aspect-square place-items-center rounded-sm font-display text-2xl font-bold ring-1 transition ${
                  s.id === seal ? 'bg-hanko text-washi ring-hanko' : 'bg-sumi-deep ring-washi/10 hover:ring-washi/40'
                }`}
              >
                {s.kanji}
              </button>
            ))}
          </div>
          <SealFigure seal={seal} className="w-full max-w-72 self-center" />
          <div className="flex flex-col gap-1">
            <h2 className="flex items-baseline gap-2">
              <span className="font-display text-3xl font-black text-hanko">{info.kanji}</span>
              <span className="text-xl font-semibold">{info.name}</span>
              <span className="ml-auto text-sm text-washi/55">{info.hands === 2 ? 'Two hands' : 'One hand'}</span>
            </h2>
            <p className="text-washi/80">{info.pose}.</p>
            <p className="text-sm text-nezumi">The figure is mirrored, like your camera view. Copy it as if it were your reflection.</p>
          </div>
          <p aria-live="polite" className="text-lg">
            Locked <span className="font-semibold tabular-nums text-kinpaku">{locks}</span> {locks === 1 ? 'time' : 'times'}
          </p>
        </aside>
      ) : (
        <aside className="flex flex-col gap-5">
          <label className="flex flex-col gap-1 text-sm">
            Technique to practice
            <select
              value={drill.id}
              onChange={(e) => pickDrill(DRILLS.find((t) => t.id === e.target.value)!)}
              className="rounded-sm bg-sumi-deep px-3 py-2 text-base ring-1 ring-washi/15 outline-none focus:ring-kinpaku"
            >
              {SET_ORDER.map((set) => (
                <optgroup key={set} label={setName(set)}>
                  {DRILLS.filter((t) => t.set === set).map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.seals.length} {t.seals.length === 1 ? 'seal' : 'seals'})
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <ol className="flex flex-wrap gap-2" aria-label="Sequence">
            {drill.seals.map((s, i) => (
              <li
                key={i}
                aria-current={i === step ? 'step' : undefined}
                className={`grid size-14 place-items-center rounded-sm font-display text-2xl font-bold ${
                  i < step ? 'stamp-in bg-hanko text-washi' : i === step ? 'text-washi ring-2 ring-kinpaku' : 'text-washi/40 ring-1 ring-washi/20'
                }`}
              >
                {sealById.get(s)!.kanji}
                <span className="sr-only">{sealById.get(s)!.name}</span>
              </li>
            ))}
          </ol>
          <div className="flex flex-col gap-2">
            <span className="text-sm text-washi/60">Next: {sealById.get(nextSeal)!.name}</span>
            <SealFigure seal={nextSeal} className="w-full max-w-64" />
            <p className="text-sm text-washi/75">{sealById.get(nextSeal)!.pose}.</p>
          </div>
          <p className="text-sm text-nezumi">
            {best[drill.id] !== undefined ? `Best: ${(best[drill.id] / 1000).toFixed(2)} s. ` : ''}
            {drill.seals.length > 1 ? 'Each seal has to follow the last within one second.' : 'A basic seal casts the moment it locks.'}
          </p>
        </aside>
      )}
    </main>
  )
}
