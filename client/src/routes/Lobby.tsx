/** Online 1v1: create or join a room by code, pick natures, ready up, fight on the server's battle. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getCamera } from '../cv/sharedCamera'
import { connect, type GameSocket } from '../net/socket'
import { onlineDriver } from '../net/onlineDriver'
import type { PlayerSlot } from '../net/protocol'
import type { NatureId, StyleId } from '../shared/skills'
import { Link } from '../ui/nav'
import { Calibrate, Fight, Loadout, Results, type FightSetup, type Result, type Setup } from './Battle'

export default function Lobby() {
  const [attempt, setAttempt] = useState(0)
  const [sock, setSock] = useState<GameSocket | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [code, setCode] = useState('')
  const [you, setYou] = useState<PlayerSlot>('p1')
  const [players, setPlayers] = useState(1)
  const [rtt, setRtt] = useState(0)
  const [setup, setSetup] = useState<Setup | null>(null)
  const [calibrated, setCalibrated] = useState(false)
  const [match, setMatch] = useState<{ natures: Record<PlayerSlot, NatureId[]>; styles: Record<PlayerSlot, StyleId | null> } | null>(null)
  const [rest, setRest] = useState<number | undefined>()
  const [result, setResult] = useState<Result | null>(null)
  const [round, setRound] = useState(0)

  useEffect(() => {
    const s = connect()
    let alive = true
    s.opened.then(
      () => alive && setSock(s),
      (e: Error) => alive && setError(`${e.message} Start it with "uvicorn main:app" in the server folder, then retry.`),
    )
    s.onClose((why) => alive && setError(why))
    const off = s.on((msg) => {
      switch (msg.type) {
        case 'room_created':
        case 'room_joined':
          setCode(msg.code)
          setYou(msg.you)
          setPlayers(msg.type === 'room_joined' ? msg.players.length : 1)
          setNotice('')
          break
        case 'match_start':
          setResult(null)
          setRound((r) => r + 1)
          setMatch({ natures: msg.natures, styles: msg.styles })
          break
        case 'opponent_left':
          setPlayers(1)
          setNotice('Your rival left the room. Share the code again to play someone else.')
          break
        case 'error':
          if (msg.code !== 'hold_rejected') setNotice(msg.message)
          break
        default:
          break
      }
    })
    const iv = window.setInterval(() => setRtt(Math.round(s.rttMs)), 1000)
    return () => {
      alive = false
      off()
      clearInterval(iv)
      s.close()
      setSock(null)
    }
  }, [attempt])

  const sendReady = useCallback(
    (s: Setup) => {
      sock?.send({ type: 'select_loadout', natures: [s.natures[0], s.natures[1]], style: s.style })
      sock?.send({ type: 'ready' })
    },
    [sock],
  )
  const onCalibrated = useCallback((r?: number) => {
    setRest(r)
    setCalibrated(true)
    if (setup) sendReady(setup)
  }, [setup, sendReady])

  const fight = useMemo<FightSetup | null>(
    () =>
      sock && match && setup
        ? {
            natures: match.natures[you],
            camera: setup.camera,
            names: { p1: 'You', p2: 'Rival' },
            rest,
            styles: { p1: match.styles[you], p2: match.styles[you === 'p1' ? 'p2' : 'p1'] },
            makeDriver: () => onlineDriver(sock, you, match.natures, match.styles),
          }
        : null,
    [sock, match, setup, you, rest],
  )

  if (error)
    return (
      <Shell>
        <p role="alert">{error}</p>
        <button
          type="button"
          onClick={() => {
            setError('')
            setCode('')
            setSetup(null)
            setMatch(null)
            setAttempt((a) => a + 1)
          }}
          className="w-fit rounded-sm bg-hanko px-5 py-2 font-medium"
        >
          Retry
        </button>
      </Shell>
    )
  if (!sock) return <Shell>Connecting to the match server…</Shell>
  if (!code) return <RoomMenu sock={sock} notice={notice} />

  if (fight)
    return (
      <div className="relative h-dvh w-full overflow-hidden">
        <Fight key={round} setup={fight} getTracker={getCamera} onEnd={setResult} />
        {result && (
          <Results
            result={result}
            againLabel="Rematch"
            loadoutLabel="Change natures"
            onAgain={() => {
              setResult(null)
              setMatch(null)
              if (setup) sendReady(setup)
            }}
            onLoadout={() => {
              setResult(null)
              setMatch(null)
              setSetup(null)
            }}
          />
        )}
      </div>
    )

  const banner = <RoomBanner code={code} players={players} rtt={rtt} notice={notice} />
  if (!setup)
    return (
      <>
        {banner}
        <Loadout
          mode="online"
          onStart={(s) => {
            setSetup(s)
            if (!s.camera || calibrated) sendReady(s)
          }}
        />
      </>
    )
  if (setup.camera && !calibrated) return <Calibrate getTracker={getCamera} onReady={onCalibrated} onBack={() => setSetup(null)} />
  return (
    <Shell>
      {banner}
      <h1 className="font-display text-4xl font-black">Ready</h1>
      <p className="text-washi/75">
        {players < 2 ? 'Waiting for a rival to join with your code.' : 'Waiting for your rival to choose natures and ready up.'}
      </p>
      <button type="button" onClick={() => setSetup(null)} className="w-fit rounded-sm px-4 py-2 ring-1 ring-washi/25 hover:ring-washi/60">
        Change natures
      </button>
    </Shell>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-6 px-6 py-10">
      <Link href="/" className="w-fit text-sm text-nezumi hover:text-washi">
        Back to title
      </Link>
      {children}
    </main>
  )
}

function RoomMenu({ sock, notice }: { sock: GameSocket; notice: string }) {
  const [join, setJoin] = useState('')
  return (
    <Shell>
      <h1 className="font-display text-4xl font-black">Duel online</h1>
      <p className="text-washi/75">Create a room and send its code to your rival, or enter the code they sent you.</p>
      <button type="button" onClick={() => sock.send({ type: 'create_room' })} className="w-fit rounded-sm bg-hanko px-6 py-3 text-lg font-semibold transition hover:brightness-110">
        Create a room
      </button>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          sock.send({ type: 'join_room', code: join })
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="text-sm text-washi/70">Room code</span>
          <input
            value={join}
            onChange={(e) => setJoin(e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5))}
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="ABCDE"
            className="w-40 rounded-sm bg-sumi-deep px-3 py-2 font-display text-2xl tracking-[0.3em] ring-1 ring-washi/25 focus:ring-kinpaku"
          />
        </label>
        <button type="submit" disabled={join.length !== 5} className="rounded-sm px-5 py-2.5 ring-1 ring-washi/25 enabled:hover:ring-washi/60 disabled:opacity-40">
          Join
        </button>
      </form>
      {notice && (
        <p role="alert" className="text-kinpaku">
          {notice}
        </p>
      )}
    </Shell>
  )
}

function RoomBanner({ code, players, rtt, notice }: { code: string; players: number; rtt: number; notice: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-md bg-sumi-deep/80 px-5 py-3 ring-1 ring-washi/10 lg:fixed lg:top-4 lg:right-4 lg:z-10">
      <span className="flex items-baseline gap-3">
        <span className="text-sm text-washi/65">Room</span>
        <span className="font-display text-3xl font-black tracking-[0.25em] text-hanko">{code}</span>
      </span>
      <button
        type="button"
        onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied(true))}
        className="rounded-sm px-3 py-1 text-sm ring-1 ring-washi/25 hover:ring-washi/60"
      >
        {copied ? 'Copied' : 'Copy code'}
      </button>
      <span className="text-sm text-washi/70" aria-live="polite">
        {players < 2 ? 'Waiting for a rival' : 'Rival is here'}
      </span>
      {rtt > 0 && <span className="text-sm text-nezumi tabular-nums">{rtt} ms</span>}
      {notice && <span className="basis-full text-sm text-kinpaku">{notice}</span>}
    </div>
  )
}
