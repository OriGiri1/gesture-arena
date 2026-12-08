/**
 * WebSocket protocol. Mirrors server/protocol.py one-to-one; both sides discriminate on `type`.
 * client_ts = performance.now()-based ms; server_ts = server monotonic ms. Inside a match every `t`
 * (and status / cooldown end times) is sim time: ms since match_start.
 */
import type { NatureId, SealId, StyleId } from '../shared/skills'
import type { BlockKind, Status } from '../game/sim/combat'

export type PlayerSlot = 'p1' | 'p2'
export type HoldKind = 'charge' | 'guard'

export type RejectReason =
  | 'not_in_match' | 'unknown_technique' | 'not_in_loadout' | 'chakra'
  | 'cooldown' | 'silenced' | 'seal_order' | 'seal_timing'

// ---- client → server ----
export type ClientMessage =
  | { type: 'create_room' }
  | { type: 'join_room'; code: string }
  | { type: 'select_loadout'; natures: [NatureId, NatureId]; style: StyleId | null }
  | { type: 'ready' }
  | { type: 'seal'; seal: SealId; client_ts: number }
  | { type: 'cast'; technique: string; seq: number; client_ts: number }
  | { type: 'hold'; kind: HoldKind; active: boolean; client_ts: number }
  /** dir is relative: +1 toward the opponent. */
  | { type: 'move'; dir: -1 | 0 | 1; client_ts: number }
  | { type: 'dash'; dir: -1 | 1; client_ts: number }
  | { type: 'jump'; client_ts: number }
  | { type: 'ping'; t0: number }

// ---- server → client ----
export interface FighterView {
  hp: number
  chakra: number
  holds: HoldKind[]
  statuses: Partial<Record<Status, number>>
  /** Your own only; empty for the opponent. */
  cooldowns: Record<string, number>
  wall_hp: number
  /** World px, arena 0 … widthPx (server orientation). */
  x: number
  /** Walk intent, relative to facing. */
  move: -1 | 0 | 1
  /** Sim time of the last jump; null before the first. */
  jump_at: number | null
  jump_base: number
  dash_until: number | null
  /** World direction. */
  dash_dir: -1 | 0 | 1
  wall_x: number
}

export interface WireShot {
  id: number
  owner: PlayerSlot
  /** null: hidden by Mist Shroud */
  tech: string | null
  delivery: 'projectile' | 'ground' | 'beam'
  hit: number
  launch_at: number
  /** px per ms; null for beams */
  speed: number | null
  /** World x the shot left from (server orientation). */
  x0: number
  weight: number
  nature: NatureId | null
  reflected: boolean
  launched: boolean
}

/** Sim events with shots as ids (their details arrive in `spawn`). */
export type WireEvent =
  | { type: 'cast'; slot: PlayerSlot; tech: string | null; t: number }
  | { type: 'launch'; shot: number; x0: number; t: number }
  | { type: 'collide'; winner: number | null; losers: number[]; x: number; t: number }
  | { type: 'hit'; shot: number; target: PlayerSlot; damage: number; block: BlockKind; t: number }
  | { type: 'parry'; shot: number; by: PlayerSlot; t: number }
  | { type: 'burn'; slot: PlayerSlot; damage: number; t: number }
  | { type: 'status'; slot: PlayerSlot; status: Status; until: number; t: number }
  | { type: 'hold'; slot: PlayerSlot; kind: HoldKind; active: boolean; t: number }
  | { type: 'interrupt'; slot: PlayerSlot; t: number }
  | { type: 'move'; slot: PlayerSlot; kind: 'dash' | 'jump' | 'knockback' | 'blink'; t: number }
  | { type: 'expire'; shot: number; t: number }
  | { type: 'ko'; winner: PlayerSlot | 'draw'; t: number }

export type ServerMessage =
  | { type: 'room_created'; code: string; you: PlayerSlot }
  | { type: 'room_joined'; code: string; you: PlayerSlot; players: PlayerSlot[] }
  | { type: 'match_start'; server_ts: number; natures: Record<PlayerSlot, NatureId[]>; styles: Record<PlayerSlot, StyleId | null> }
  | { type: 'tick'; t: number; fighters: Record<PlayerSlot, FighterView>; spawn: WireShot[]; events: WireEvent[] }
  | { type: 'opp_seal'; seal: SealId | null; server_ts: number }
  | { type: 'cast_accepted'; technique: string; seq: number }
  | { type: 'cast_rejected'; seq: number; reason: RejectReason }
  | { type: 'match_end'; winner: PlayerSlot | null; reason: 'ko' | 'forfeit' }
  | { type: 'pong'; t0: number; server_ts: number }
  | { type: 'opponent_left' }
  | { type: 'error'; code: string; message: string }

const SERVER_TYPES = new Set<ServerMessage['type']>([
  'room_created', 'room_joined', 'match_start', 'tick', 'opp_seal', 'cast_accepted',
  'cast_rejected', 'match_end', 'pong', 'opponent_left', 'error',
])
/** Parses a server frame. The server is trusted for shape; this guards against garbage and version skew. */
export function parseServerMessage(data: string): ServerMessage | null {
  let msg: unknown
  try {
    msg = JSON.parse(data)
  } catch {
    return null
  }
  if (typeof msg !== 'object' || msg === null) return null
  const type = (msg as { type?: unknown }).type
  return typeof type === 'string' && SERVER_TYPES.has(type as ServerMessage['type']) ? (msg as ServerMessage) : null
}
