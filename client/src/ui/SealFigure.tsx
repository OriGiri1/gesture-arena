import { HAND_CHAINS } from '../cv/sealReader'
import { sealById, type SealId } from '../shared/skills'

type Pt = [number, number]
interface Template {
  hands: Pt[][]
}

// Written by ml-pipeline/train.py next to the model: the most typical recorded frame per seal.
const files = import.meta.glob<Record<string, Template>>('../cv/model/seal-templates.json', { eager: true, import: 'default' })
const templates: Record<string, Template> = Object.values(files)[0] ?? {}

const TIPS = [4, 8, 12, 16, 20]
const PALM = [0, 1, 5, 9, 13, 17]

/** Brush-stroke hand diagram of a seal, mirrored so it reads like the player's own reflection. */
export function SealFigure({ seal, className = '' }: { seal: SealId; className?: string }) {
  const info = sealById.get(seal)!
  const t = templates[seal]
  if (!t) {
    return (
      <div className={`grid aspect-square place-items-center rounded-md bg-sumi-deep/60 ${className}`} role="img" aria-label={`${info.name}: no guide pose recorded yet`}>
        <span className="font-display text-5xl text-washi/25">{info.kanji}</span>
      </div>
    )
  }
  const hands = t.hands.map((h) => h.map(([x, y]) => [-x, y] as Pt))
  const xs = hands.flat().map((p) => p[0])
  const ys = hands.flat().map((p) => p[1])
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2
  const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 1.3
  const k = 100 / size
  const map = ([x, y]: Pt) => [50 + (x - cx) * k, 50 + (y - cy) * k] as const
  const path = (ids: readonly number[], h: Pt[]) => ids.map((i, n) => `${n ? 'L' : 'M'}${map(h[i]).map((v) => v.toFixed(1)).join(' ')}`).join('')

  return (
    <svg viewBox="0 0 100 100" className={`aspect-square rounded-md bg-sumi-deep/60 ${className}`} role="img" aria-label={`${info.name}: ${info.pose}`}>
      {hands.map((h, i) => (
        // The second hand is drawn in verdigris so two-hand seals read as two shapes, not one tangle.
        <g key={i} color={i === 0 ? 'var(--color-washi)' : '#7fc4bb'}>
          <path d={`${path(PALM, h)}Z`} fill="currentColor" fillOpacity={0.12} />
          {HAND_CHAINS.map((c, j) => (
            <path key={j} d={path(c, h)} fill="none" stroke="currentColor" strokeWidth={3.2} strokeLinecap="round" strokeLinejoin="round" />
          ))}
          {TIPS.map((tip) => {
            const [x, y] = map(h[tip])
            return <circle key={tip} cx={x} cy={y} r={2.4} fill="var(--color-hanko)" />
          })}
        </g>
      ))}
    </svg>
  )
}
