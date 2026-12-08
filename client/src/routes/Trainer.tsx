import { useCallback, useEffect, useRef, useState } from 'react'
import { HandLandmarker } from '@mediapipe/tasks-vision'
import { cameraErrorMessage, createHandTracker, type HandTracker, type TrackerFrame } from '../cv/handTracker'
import { extractFeatures, FEATURE_DIM, FEATURE_VERSION, mirrorHands, type Hand } from '../cv/landmarkNormalizer'
import { classifier, modelError } from '../cv/sealReader'
import { blockCursor } from '../cv/sharedCamera'
import { SealFigure } from '../ui/SealFigure'
import { SealPipeline, type ClassLabel, type ComboEvent } from '../cv/comboStateMachine'
import { CLASS_LABELS, sealById, skills } from '../shared/skills'

type Status = { kind: 'off' } | { kind: 'loading' } | { kind: 'ready'; delegate: string } | { kind: 'error'; message: string }

interface Sample {
  label: ClassLabel
  features: number[]
  mirrored: number[]
  hands: number[][][]
}

interface StripItem {
  id: number
  kanji: string
  label: string
  tone: 'seal' | 'cast' | 'miss'
}


const round = (v: number) => Math.round(v * 1e6) / 1e6
const requiredHands = (label: ClassLabel) => (label === 'idle' ? 1 : (sealById.get(label)?.hands ?? 1))
const labelName = (label: ClassLabel) => (label === 'idle' ? 'Idle' : (sealById.get(label)?.name ?? label))
const emptyCounts = () => Object.fromEntries(CLASS_LABELS.map((l) => [l, 0])) as Record<ClassLabel, number>

export default function Trainer() {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const trackerRef = useRef<HandTracker | null>(null)
  const stopRef = useRef<(() => void) | null>(null)
  const samplesRef = useRef<Sample[]>([])
  const takesRef = useRef<number[]>([])
  const recordingRef = useRef(false)
  const selectedRef = useRef<ClassLabel>('rat')
  const featRef = useRef(new Float32Array(FEATURE_DIM))
  const mirrorRef = useRef(new Float32Array(FEATURE_DIM))
  const inferRef = useRef<number[]>([])
  const pipelineRef = useRef<SealPipeline | null>(null)
  const stripId = useRef(0)
  const lastUiRef = useRef(0)

  const [status, setStatus] = useState<Status>({ kind: 'off' })
  const [selected, setSelected] = useState<ClassLabel>('rat')
  const [person, setPerson] = useState('')
  const [counts, setCounts] = useState(emptyCounts)
  const [recording, setRecording] = useState(false)
  const [hint, setHint] = useState('')
  const [top, setTop] = useState<{ label: ClassLabel; p: number }[]>([])
  const [p95, setP95] = useState(0)
  const [strip, setStrip] = useState<StripItem[]>([])

  const pushStrip = useCallback((item: Omit<StripItem, 'id'>) => {
    setStrip((s) => [...s.slice(-9), { ...item, id: stripId.current++ }])
  }, [])

  // The trainer listens to every technique, so any sequence can be rehearsed here.
  if (pipelineRef.current === null) {
    pipelineRef.current = new SealPipeline(skills.techniques, skills.lock, skills.lock.interSealGapMs, (e: ComboEvent) => {
      if (e.type === 'lock') pushStrip({ kanji: sealById.get(e.seal)!.kanji, label: sealById.get(e.seal)!.name, tone: 'seal' })
      else if (e.type === 'cast') pushStrip({ kanji: '術', label: e.technique.name, tone: 'cast' })
      else if (e.type === 'hold' && e.active) pushStrip({ kanji: '守', label: e.technique.name, tone: 'cast' })
      else if (e.type === 'fizzle' || e.type === 'break') pushStrip({ kanji: '×', label: e.type === 'fizzle' ? 'Too slow' : 'Sequence broken', tone: 'miss' })
    })
  }

  const draw = useCallback((f: TrackerFrame) => {
    const canvas = canvasRef.current
    if (!canvas) return
    if (canvas.width !== f.width) canvas.width = f.width
    if (canvas.height !== f.height) canvas.height = f.height
    const ctx = canvas.getContext('2d')!
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.lineCap = 'round'
    for (const hand of f.result.landmarks) {
      ctx.strokeStyle = 'rgba(233,226,208,0.85)'
      ctx.lineWidth = 3
      ctx.beginPath()
      for (const { start, end } of HandLandmarker.HAND_CONNECTIONS) {
        ctx.moveTo(hand[start].x * f.width, hand[start].y * f.height)
        ctx.lineTo(hand[end].x * f.width, hand[end].y * f.height)
      }
      ctx.stroke()
      ctx.fillStyle = '#d4372c'
      for (const l of hand) {
        ctx.beginPath()
        ctx.arc(l.x * f.width, l.y * f.height, 3.5, 0, Math.PI * 2)
        ctx.fill()
      }
    }
    // Lock progress: a brush ring around the first hand fills over the debounce frames.
    const progress = pipelineRef.current?.debouncer.progress ?? 0
    const hand = f.result.landmarks[0]
    if (progress > 0 && hand) {
      ctx.strokeStyle = '#c8a04a'
      ctx.lineWidth = 6
      ctx.beginPath()
      ctx.arc(hand[9].x * f.width, hand[9].y * f.height, 70, -Math.PI / 2, -Math.PI / 2 + progress * Math.PI * 2)
      ctx.stroke()
    }
    // Time left to lock the next seal of a sequence: a thin ring that shrinks to nothing.
    const gapLeft = pipelineRef.current?.combo.gapLeft(f.t) ?? 0
    if (gapLeft > 0 && hand) {
      ctx.strokeStyle = 'rgba(233,226,208,0.6)'
      ctx.lineWidth = 3
      ctx.beginPath()
      ctx.arc(hand[9].x * f.width, hand[9].y * f.height, 84, -Math.PI / 2, -Math.PI / 2 + gapLeft * Math.PI * 2)
      ctx.stroke()
    }
  }, [])

  const onFrame = useCallback(
    (f: TrackerFrame) => {
      const hands = f.result.landmarks as Hand[]
      const feats = featRef.current
      const pipeline = pipelineRef.current!

      const times = inferRef.current
      times.push(f.inferenceMs)
      if (times.length > 120) times.shift()

      let uiTop: { label: ClassLabel; p: number }[] | null = null
      if (hands.length === 0) {
        pipeline.push('idle', 1, f.t)
      } else {
        extractFeatures(hands, f.width, f.height, feats)
        if (classifier) {
          const pred = classifier.predict(feats)
          pipeline.push(pred.label, pred.confidence, f.t)
          const probs = classifier.probs
          uiTop = classifier.classes
            .map((label, i) => ({ label, p: probs[i] }))
            .sort((a, b) => b.p - a.p)
            .slice(0, 3)
        }
      }

      if (recordingRef.current) {
        const label = selectedRef.current
        if (hands.length >= requiredHands(label)) {
          extractFeatures(mirrorHands(hands), f.width, f.height, mirrorRef.current)
          samplesRef.current.push({
            label,
            features: Array.from(feats, round),
            mirrored: Array.from(mirrorRef.current, round),
            hands: hands.map((h) => h.map((l) => [round(l.x), round(l.y), round(l.z)])),
          })
          setCounts((c) => ({ ...c, [label]: c[label] + 1 }))
          setHint('')
        } else {
          setHint(requiredHands(label) === 2 ? 'Bring both hands into view.' : 'Bring your hand into view.')
        }
      }

      draw(f)

      // UI readouts at ~8 Hz; the overlay above runs every frame.
      if (f.t - lastUiRef.current > 125) {
        lastUiRef.current = f.t
        if (uiTop) setTop(uiTop)
        const sorted = [...times].sort((a, b) => a - b)
        setP95(sorted[Math.floor(sorted.length * 0.95)] ?? 0)
      }
    },
    [draw],
  )

  const startCamera = useCallback(async () => {
    if (!videoRef.current) return
    setStatus({ kind: 'loading' })
    try {
      const tracker = await createHandTracker(videoRef.current, { detectHz: skills.lock.detectHz })
      trackerRef.current = tracker
      stopRef.current = tracker.start(onFrame)
      setStatus({ kind: 'ready', delegate: tracker.delegate })
    } catch (err) {
      setStatus({ kind: 'error', message: cameraErrorMessage(err) })
    }
  }, [onFrame])

  // Recording Dog (a fist) must not press buttons, so the hands-free cursor rests here.
  useEffect(() => {
    const release = blockCursor()
    return () => {
      release()
      stopRef.current?.()
      trackerRef.current?.dispose()
    }
  }, [])

  const setRec = useCallback((on: boolean) => {
    if (on === recordingRef.current) return
    recordingRef.current = on
    if (on) takesRef.current.push(samplesRef.current.length)
    setRecording(on)
    if (!on) setHint('')
  }, [])

  useEffect(() => {
    const typing = (e: KeyboardEvent) => e.target instanceof HTMLInputElement
    const down = (e: KeyboardEvent) => {
      if (e.code === 'Space' && !typing(e)) {
        e.preventDefault()
        setRec(true)
      }
    }
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') setRec(false)
    }
    // Unsaved samples would be lost on reload; ask first.
    const leave = (e: BeforeUnloadEvent) => {
      if (samplesRef.current.length > 0) e.preventDefault()
    }
    const blur = () => setRec(false)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    window.addEventListener('beforeunload', leave)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
      window.removeEventListener('beforeunload', leave)
    }
  }, [setRec])

  const choose = (label: ClassLabel) => {
    selectedRef.current = label
    setSelected(label)
  }

  const undoTake = () => {
    const start = takesRef.current.pop()
    if (start === undefined) return
    samplesRef.current.length = start
    const c = emptyCounts()
    for (const s of samplesRef.current) c[s.label]++
    setCounts(c)
  }

  const exportDataset = () => {
    const tag = person.trim().replace(/[^\w-]+/g, '_') || 'anonymous'
    const video = videoRef.current
    const data = {
      featureVersion: FEATURE_VERSION,
      featureDim: FEATURE_DIM,
      person: tag,
      createdAt: new Date().toISOString(),
      frameSize: [video?.videoWidth ?? 0, video?.videoHeight ?? 0],
      classes: CLASS_LABELS,
      // Tracking speed on this machine, so performance can be checked from the dataset alone.
      cv: {
        delegate: status.kind === 'ready' ? status.delegate : null,
        p95InferenceMs: Math.round(p95 * 10) / 10,
        medianInferenceMs: (() => {
          const s = [...inferRef.current].sort((a, b) => a - b)
          return Math.round((s[Math.floor(s.length / 2)] ?? 0) * 10) / 10
        })(),
      },
      samples: samplesRef.current,
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `seals-${tag}-${data.createdAt.slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    samplesRef.current = []
    takesRef.current = []
    setCounts(emptyCounts())
  }

  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  const seal = selected === 'idle' ? null : sealById.get(selected)

  return (
    <main className="mx-auto grid max-w-7xl gap-8 p-6 lg:grid-cols-[minmax(0,1fr)_24rem]">
      <section aria-label="Camera" className="space-y-4">
        <header className="flex items-baseline justify-between gap-4">
          <h1 className="font-display text-3xl font-bold">Seal trainer</h1>
          {status.kind === 'ready' && (
            <p className="text-sm text-nezumi">
              Tracking on {status.delegate}, p95 {p95.toFixed(1)} ms
            </p>
          )}
        </header>

        <div className="relative aspect-[4/3] overflow-hidden rounded-sm bg-sumi-deep ring-1 ring-washi/10">
          {/* Mirrored like a mirror, so moving right moves right on screen. */}
          <video ref={videoRef} className="absolute inset-0 h-full w-full -scale-x-100 object-cover opacity-70" />
          <canvas ref={canvasRef} className="absolute inset-0 h-full w-full -scale-x-100 object-cover" />

          {status.kind !== 'ready' && (
            <div className="absolute inset-0 grid place-items-center p-8 text-center">
              <div className="max-w-sm space-y-4">
                {status.kind === 'error' ? (
                  <p role="alert" className="text-washi">{status.message}</p>
                ) : (
                  <p className="text-washi/80">
                    The trainer needs your camera to see your hands. Video stays on this device.
                  </p>
                )}
                <button
                  type="button"
                  onClick={startCamera}
                  disabled={status.kind === 'loading'}
                  className="rounded-sm bg-hanko px-5 py-2.5 font-medium text-washi transition hover:brightness-110 disabled:opacity-60"
                >
                  {status.kind === 'loading' ? 'Starting camera…' : status.kind === 'error' ? 'Retry' : 'Start camera'}
                </button>
              </div>
            </div>
          )}

          {recording && (
            <p className="absolute top-3 left-3 flex items-center gap-2 rounded-sm bg-sumi/80 px-3 py-1 text-sm">
              <span className="size-2.5 animate-pulse rounded-full bg-hanko" aria-hidden />
              Recording {labelName(selected)}
            </p>
          )}
          {hint && (
            <p role="status" className="absolute bottom-3 left-3 rounded-sm bg-sumi/80 px-3 py-1 text-sm text-kinpaku">
              {hint}
            </p>
          )}
        </div>

        <div aria-live="polite" aria-label="Recent seals" className="flex min-h-16 flex-wrap items-center gap-2">
          {strip.length === 0 ? (
            <p className="text-sm text-nezumi">Locked seals and techniques appear here.</p>
          ) : (
            strip.map((s) => (
              <span
                key={s.id}
                title={s.label}
                className={`stamp-in grid size-14 place-items-center rounded-sm font-display text-2xl font-bold ${
                  s.tone === 'seal' ? 'bg-hanko text-washi' : s.tone === 'cast' ? 'bg-kinpaku text-sumi' : 'bg-nezumi/40 text-washi'
                }`}
              >
                {s.kanji}
                <span className="sr-only">{s.label}</span>
              </span>
            ))
          )}
        </div>
      </section>

      <aside className="space-y-6">
        <section aria-labelledby="pick" className="space-y-3">
          <h2 id="pick" className="font-display text-xl font-semibold">Pick a seal to record</h2>
          <div className="grid grid-cols-4 gap-2">
            {CLASS_LABELS.map((label) => {
              const s = label === 'idle' ? null : sealById.get(label)
              const active = label === selected
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => choose(label)}
                  className={`flex flex-col items-center rounded-sm px-1 py-2 ring-1 transition ${
                    active ? 'bg-hanko text-washi ring-hanko' : 'bg-sumi-deep ring-washi/10 hover:ring-washi/40'
                  }`}
                >
                  <span className="font-display text-2xl leading-none font-bold">{s?.kanji ?? '無'}</span>
                  <span className="mt-1 text-xs">{labelName(label)}</span>
                  <span className={`text-xs tabular-nums ${active ? 'text-washi/80' : 'text-nezumi'}`}>{counts[label]}</span>
                </button>
              )
            })}
          </div>
          <div className="flex gap-3">
            {seal && <SealFigure seal={seal.id} className="w-28 shrink-0" />}
            {seal ? (
              <p className="text-sm text-washi/80">
                {`${seal.pose}. ${seal.hands === 2 ? 'Use both hands.' : 'Either hand works.'}`}
              </p>
            ) : (
              <div className="space-y-1 text-sm text-washi/80">
                <p>Anything that is not a seal. Record many short, different takes:</p>
                <ul className="list-disc space-y-0.5 pl-5">
                  <li>hands dropping or half out of frame, edge-on, back of the hand</li>
                  <li>loose fists turned away, fingers half bent, one hand then both</li>
                  <li>open palms and relaxed, half-curled hands: these are idle now</li>
                  <li>moving from one seal to the next without stopping on either</li>
                </ul>
                <p className="text-kinpaku">
                  Never hold a shaka (thumb + pinky out, that is Monkey) or both index fingers up (Snake).
                </p>
                <p className="text-nezumi">Aim for about twice as many idle samples as one seal.</p>
              </div>
            )}
          </div>
        </section>

        <section className="space-y-3">
          <button
            type="button"
            onPointerDown={() => setRec(true)}
            onPointerUp={() => setRec(false)}
            onPointerLeave={() => setRec(false)}
            disabled={status.kind !== 'ready'}
            className="w-full rounded-sm bg-washi py-3 font-medium text-sumi transition hover:brightness-95 disabled:opacity-40"
          >
            {recording ? 'Recording…' : 'Hold to record (or hold Space)'}
          </button>
          <p className="text-sm text-nezumi">
            Aim for 150+ samples per seal. Move your hands a little, tilt them, and change distance while recording.
          </p>
          <div className="flex gap-2">
            <button type="button" onClick={undoTake} className="flex-1 rounded-sm py-2 ring-1 ring-washi/20 hover:ring-washi/50">
              Undo last take
            </button>
          </div>
        </section>

        <section aria-labelledby="save" className="space-y-3">
          <h2 id="save" className="font-display text-xl font-semibold">Save the dataset</h2>
          <label className="block text-sm">
            Your name or tag
            <input
              name="person"
              autoComplete="nickname"
              value={person}
              onChange={(e) => setPerson(e.target.value)}
              placeholder="e.g. tan"
              className="mt-1 w-full rounded-sm bg-sumi-deep px-3 py-2 ring-1 ring-washi/15 outline-none focus:ring-kinpaku"
            />
          </label>
          <button
            type="button"
            onClick={exportDataset}
            disabled={total === 0}
            className="w-full rounded-sm bg-rokusho py-2.5 font-medium text-washi transition hover:brightness-110 disabled:opacity-40"
          >
            Download {total} samples
          </button>
          <p className="text-sm text-nezumi">
            Put the file in ml-pipeline/datasets, then run python train.py. The game picks up the new model on its own.
          </p>
        </section>

        <section aria-labelledby="live" className="space-y-2">
          <h2 id="live" className="font-display text-xl font-semibold">Live prediction</h2>
          {!classifier ? (
            <p className="text-sm text-washi/80">{modelError || 'No model yet: record and train first.'}</p>
          ) : (
            <ul className="space-y-1.5">
              {top.map(({ label, p }) => (
                <li key={label} className="grid grid-cols-[5rem_1fr_3rem] items-center gap-2 text-sm">
                  <span>{labelName(label)}</span>
                  <span className="h-2 rounded-full bg-sumi-deep">
                    <span
                      className={`block h-full rounded-full ${p >= skills.lock.minConfidence ? 'bg-kinpaku' : 'bg-nezumi'}`}
                      style={{ width: `${p * 100}%` }}
                    />
                  </span>
                  <span className="text-right tabular-nums">{Math.round(p * 100)}%</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </aside>
    </main>
  )
}
