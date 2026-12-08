import { useEffect, useRef } from 'react'
import { skills, type SealId } from '../shared/skills'
import { SealFigure } from './SealFigure'

const BASIC_ROLE: Partial<Record<SealId, string>> = {
  rat: 'Alone: Needle',
  monkey: 'Alone: Palm Burst',
  bird: 'Hold: Wing Guard',
  dog: 'Hold: Gather Chakra',
}

/** One seal: how it looks from your side of the camera, and how to form it. */
export function SealCard({ seal, highlight = false }: { seal: SealId; highlight?: boolean }) {
  const s = skills.seals.find((x) => x.id === seal)!
  return (
    <article className={`flex flex-col gap-2 rounded-md bg-sumi-deep/70 p-3 ring-1 ${highlight ? 'ring-kinpaku' : 'ring-washi/10'}`}>
      <SealFigure seal={seal} className="w-full" />
      <h3 className="flex items-baseline gap-2">
        <span className="font-display text-2xl font-black text-hanko">{s.kanji}</span>
        <span className="font-semibold">{s.name}</span>
      </h3>
      <p className="-mt-1 text-xs text-washi/55">{s.hands === 2 ? 'Two hands' : 'One hand'}</p>
      <p className="text-sm leading-snug text-washi/75">{s.pose}.</p>
      {BASIC_ROLE[seal] && <p className="text-xs text-kinpaku">{BASIC_ROLE[seal]}</p>}
    </article>
  )
}

/** All twelve seals in a modal. Uses the native dialog, so Escape and focus trapping come for free. */
export function SealGuideDialog({ open, onClose, highlight = [] }: { open: boolean; onClose: () => void; highlight?: readonly SealId[] }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal()
    else if (!open && d.open) d.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
      aria-labelledby="seal-guide-title"
      className="m-auto max-h-[92dvh] w-[min(72rem,94vw)] rounded-md bg-sumi p-0 text-washi shadow-2xl backdrop:bg-sumi-deep/80"
    >
      <div className="flex flex-col gap-5 p-6">
        <header className="flex items-start gap-4">
          <div className="flex flex-col gap-1">
            <h2 id="seal-guide-title" className="font-display text-3xl font-black">
              Seal guide
            </h2>
            <p className="max-w-prose text-sm text-washi/70">
              Each figure shows the seal the way you see yourself in the camera. Hold it still until the gold ring
              closes, then move straight to the next seal.
            </p>
          </div>
          <button type="button" onClick={onClose} className="ml-auto rounded-sm px-4 py-2 ring-1 ring-washi/25 hover:ring-washi/60">
            Close
          </button>
        </header>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {skills.seals.map((s) => (
            <SealCard key={s.id} seal={s.id} highlight={highlight.includes(s.id)} />
          ))}
        </div>
      </div>
    </dialog>
  )
}
