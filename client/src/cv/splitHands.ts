/**
 * Local 2P on one camera: hands are split by which half of the frame they're in. The picture is
 * shown mirrored, so the player on the left of the screen (p1) is on the right of the raw frame.
 * Hands inside the centre band belong to nobody, so a hand reaching across can't misfire for the
 * other player.
 *
 * shortcut: one landmarker with numHands 4 over the whole frame. The plan's two half-frame
 * landmarkers keep more pixels per hand; switch if players standing back lose tracking.
 */
import type { Hand } from './landmarkNormalizer'

/** Width of the no-one's band, as a fraction of the frame. ArenaRenderer paints the same band. */
export const DEAD_ZONE = 0.08

export function splitHands(hands: readonly Hand[]): [p1: Hand[], p2: Hand[]] {
  const p1: Hand[] = []
  const p2: Hand[] = []
  for (const h of hands) {
    const x = h[9].x // middle knuckle: steadier than the wrist while forming seals
    if (x > 0.5 + DEAD_ZONE / 2) p1.push(h)
    else if (x < 0.5 - DEAD_ZONE / 2) p2.push(h)
  }
  return [p1, p2]
}
