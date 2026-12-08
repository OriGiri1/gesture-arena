/** Local 2P: two players, one camera split down the middle (or one keyboard split left/right). */
import { useCallback, useMemo, useState } from 'react'
import { getCamera } from '../cv/sharedCamera'
import { localDriver } from '../game/drivers'
import type { NatureId, StyleId } from '../shared/skills'
import { Fight, Loadout, Results, type FightSetup, type Result, type Setup } from './Battle'

export default function Versus() {
  const [left, setLeft] = useState<Setup | null>(null)
  const [right, setRight] = useState<{ natures: NatureId[]; style: StyleId | null } | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [round, setRound] = useState(0)
  const onEnd = useCallback((r: Result) => setResult(r), [])

  const fight = useMemo<FightSetup | null>(
    () =>
      left &&
      right && {
        natures: left.natures,
        natures2: right.natures,
        camera: left.camera,
        names: { p1: 'Left player', p2: 'Right player' },
        styles: { p1: left.style, p2: right.style },
        makeDriver: () => localDriver(left.natures, right.natures, undefined, { styles: { p1: left.style, p2: right.style } }),
      },
    [left, right],
  )

  if (!left) return <Loadout key="left" mode="left" onStart={setLeft} />
  if (!right || !fight) return <Loadout key="right" mode="right" onStart={(s) => setRight({ natures: s.natures, style: s.style })} onBack={() => setLeft(null)} />
  return (
    <div className="relative h-dvh w-full overflow-hidden">
      {left.camera && (
        <p className="pointer-events-none absolute top-14 left-1/2 z-10 -translate-x-1/2 rounded-sm bg-sumi-deep/70 px-3 py-1 text-sm text-washi/75">
          Stand side by side. Keep your hands on your own side of the dotted line.
        </p>
      )}
      <Fight key={round} setup={fight} getTracker={getCamera} onEnd={onEnd} />
      {result && (
        <Results
          result={result}
          againLabel="Rematch"
          onAgain={() => {
            setResult(null)
            setRound((r) => r + 1)
          }}
          onLoadout={() => {
            setResult(null)
            setLeft(null)
            setRight(null)
          }}
        />
      )}
    </div>
  )
}
