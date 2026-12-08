/** An online match as a Fight driver: inputs go to the server, the battle is the server's, mirrored. */
import type { Driver } from '../game/drivers'
import { skills, type NatureId, type SealId, type StyleId } from '../shared/skills'
import { OnlineMirror } from './onlineMirror'
import type { PlayerSlot } from './protocol'
import type { GameSocket } from './socket'

export function onlineDriver(
  sock: GameSocket,
  me: PlayerSlot,
  natures: Record<PlayerSlot, NatureId[]>,
  styles?: Record<PlayerSlot, StyleId | null>,
): Driver {
  const mirror = new OnlineMirror(me, natures, styles)
  const b = mirror.battle
  let seq = 0
  let opp: (SealId | null)[] = []
  let oppAt = 0
  let lastMove: -1 | 0 | 1 = 0

  const off = sock.on((msg) => {
    const now = performance.now()
    switch (msg.type) {
      case 'tick':
        mirror.apply(msg, now)
        if (msg.events.some((e) => e.type === 'cast' && e.slot !== me)) opp = []
        break
      case 'opp_seal':
        opp = [...opp.slice(-4), msg.seal]
        oppAt = now
        break
      case 'cast_rejected':
        d.onReject('p1', msg.reason)
        break
      case 'error':
        if (msg.code === 'hold_rejected') d.onReject('p1', 'hold')
        else if (msg.code === 'move_rejected' && msg.message !== 'airborne') d.onReject('p1', msg.message)
        break
      case 'match_end':
        // A KO already arrived as a tick event; this covers a forfeit.
        if (b.winner === null) {
          b.winner = msg.winner === null ? 'draw' : msg.winner === me ? 'p1' : 'p2'
          b.events.push({ type: 'ko', winner: b.winner, t: b.t })
        }
        break
      default:
        break
    }
  })

  const d: Driver = {
    battle: b,
    onReject: () => undefined,
    seal: (_slot, seal) => sock.send({ type: 'seal', seal, client_ts: performance.now() }),
    cast: (_slot, technique) => sock.send({ type: 'cast', technique, seq: ++seq, client_ts: performance.now() }),
    hold: (_slot, kind, active) => sock.send({ type: 'hold', kind, active, client_ts: performance.now() }),
    move(_slot, dir) {
      if (dir === lastMove) return // intent is held server-side; send changes only
      lastMove = dir
      sock.send({ type: 'move', dir, client_ts: performance.now() })
    },
    dash: (_slot, dir) => sock.send({ type: 'dash', dir, client_ts: performance.now() }),
    jump: () => sock.send({ type: 'jump', client_ts: performance.now() }),
    update(now) {
      mirror.advance(now)
      if (opp.length && now - oppAt > skills.lock.interSealGapMs) opp = []
    },
    opponentStrip: () => opp,
    dispose: off,
  }
  return d
}
