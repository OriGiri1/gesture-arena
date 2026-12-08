import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Link, usePath } from './ui/nav'
import { GestureCursor } from './ui/GestureCursor'
import { cursorStore, getCamera } from './cv/sharedCamera'
import { cameraErrorMessage } from './cv/handTracker'
import { drawCameraFrame } from './ui/cameraCanvas'

// Routes load lazily so MediaPipe and Pixi only download where they're used.
const Trainer = lazy(() => import('./routes/Trainer'))
const Battle = lazy(() => import('./routes/Battle'))
const Dojo = lazy(() => import('./routes/Dojo'))
const Versus = lazy(() => import('./routes/Versus'))
const Lobby = lazy(() => import('./routes/Lobby'))

const ROUTES: Record<string, React.ComponentType> = { '/trainer': Trainer, '/battle': Battle, '/dojo': Dojo, '/versus': Versus, '/online': Lobby }

/** Round live preview: proof from the first screen that the camera sees your hands. */
function InkMirror() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let stop: (() => void) | null = null
    let cancelled = false
    void getCamera().then((t) => {
      if (!cancelled) stop = t.start((f) => ref.current && drawCameraFrame(ref.current, t.video, f))
    }, () => undefined)
    return () => {
      cancelled = true
      stop?.()
    }
  }, [])
  return <canvas ref={ref} aria-label="Camera preview" className="aspect-square w-56 -scale-x-100 rounded-full object-cover ring-4 ring-washi/15" />
}

function Home() {
  const handsFree = useSyncExternalStore(cursorStore.subscribe, cursorStore.handsFree)
  const [error, setError] = useState('')
  const enable = async () => {
    setError('')
    try {
      await getCamera()
      cursorStore.setHandsFree(true)
    } catch (e) {
      setError(cameraErrorMessage(e))
    }
  }
  const items: [string, string, string][] = [
    ['/battle', 'Fight the Ink Oni', 'Weave seals against an opponent that reads your loadout.'],
    ['/versus', 'Duel side by side', 'Two players, one camera: each keeps to their half.'],
    ['/online', 'Duel online', 'Share a five-letter code with a rival anywhere.'],
    ['/dojo', 'Learn the seals', 'Copy each seal with live feedback, then drill whole techniques.'],
    ['/trainer', 'Record your seals', 'Teach the game your hands, so it recognizes you better.'],
  ]

  return (
    <main className="mx-auto grid min-h-dvh max-w-5xl content-center gap-12 p-8 md:grid-cols-[1fr_auto]">
      <div className="flex flex-col gap-8">
        <h1 className="font-display text-6xl font-black tracking-tight">
          Gesture<span className="text-hanko">印</span>Arena
        </h1>
        <nav aria-label="Main" className="flex flex-col gap-3">
          {items.map(([href, label, note], i) => (
            <Link
              key={href}
              href={href}
              className={`group flex flex-col rounded-sm border-l-4 px-5 py-3 transition ${i === 0 ? 'border-hanko bg-hanko/15 hover:bg-hanko/25' : 'border-washi/20 hover:border-washi/60 hover:bg-washi/5'}`}
            >
              <span className="text-xl font-semibold">{label}</span>
              <span className="text-sm text-washi/65">{note}</span>
            </Link>
          ))}
        </nav>
      </div>

      <aside className="flex flex-col items-center gap-4 md:w-64">
        {handsFree ? (
          <>
            <InkMirror />
            <p className="text-center text-sm text-washi/75">Aim with an open hand. Close your fist for a moment to press.</p>
            <button type="button" onClick={() => cursorStore.setHandsFree(false)} className="rounded-sm px-4 py-2 text-sm ring-1 ring-washi/25 hover:ring-washi/60">
              Turn off hands-free
            </button>
          </>
        ) : (
          <>
            <div className="grid aspect-square w-56 place-items-center rounded-full bg-sumi-deep ring-4 ring-washi/10">
              <span className="font-display text-7xl text-washi/20">手</span>
            </div>
            <button type="button" onClick={enable} className="rounded-sm bg-washi px-5 py-2.5 font-medium text-sumi transition hover:brightness-95">
              Use hands-free controls
            </button>
            <p className="text-center text-sm text-washi/60">Navigate every screen from where you stand. Video stays on this device.</p>
            {error && <p role="alert" className="text-center text-sm text-kinpaku">{error}</p>}
          </>
        )}
      </aside>
    </main>
  )
}

export default function App() {
  const Page = ROUTES[usePath()] ?? Home
  return (
    <>
      <Suspense fallback={<p className="p-8 text-nezumi">Loading…</p>}>
        <Page />
      </Suspense>
      <GestureCursor />
    </>
  )
}
