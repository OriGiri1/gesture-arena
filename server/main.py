"""GestureArena match server: rooms, loadouts, and the authoritative combat sim over WebSocket.

    uvicorn main:app --reload        # ws://localhost:8000/ws

With a built client (client/dist, or STATIC_DIR) it also serves the game itself, so one container
is the whole deployment: the page and /ws share an origin.

Clients run hand tracking locally and send only seal/cast/hold/move/dash/jump events, never video. Each match runs
combat.py (the same rules as the client sim, pinned by shared/combat-vectors.json) at 60 Hz. A cast is
accepted only if the sim allows it and the player's relayed seal events spell the technique in order
at human-possible speed. Results go out as per-player `tick` messages so Mist Shroud can hide the
caster's technique from the opponent.
"""

from __future__ import annotations

import asyncio
import math
import mimetypes
import os
import secrets
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from pydantic import BaseModel, ValidationError

import combat as c
import protocol as p

LOCK = c.SKILLS["lock"]
SEAL_SLACK_MS = 250  # network jitter allowance on top of the client's inter-seal window
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ"  # no I, L, O: easy to read aloud
STATE_EVERY_MS = 100  # quiet-time tick rate; any sim event is sent at once

_T0 = time.monotonic()


def now_ms() -> float:
    return (time.monotonic() - _T0) * 1000


@dataclass
class Player:
    ws: WebSocket
    slot: p.PlayerSlot
    natures: tuple[p.NatureId, p.NatureId] | None = None
    style: p.StyleId | None = None
    ready: bool = False
    seals: deque[tuple[str, float]] = field(default_factory=lambda: deque(maxlen=8))


@dataclass
class Room:
    code: str
    players: dict[p.PlayerSlot, Player] = field(default_factory=dict)
    battle: c.Battle | None = None
    t0: float = 0.0  # server time of sim t = 0
    next_shot: int = 1  # first shot id not yet sent to clients
    last_tick: float = 0.0
    task: asyncio.Task | None = None

    @property
    def in_match(self) -> bool:
        return self.battle is not None and self.battle.winner is None

    def opponent(self, slot: p.PlayerSlot) -> Player | None:
        return self.players.get("p2" if slot == "p1" else "p1")


# shortcut: in-memory rooms, single process; move to Redis when running >1 instance.
rooms: dict[str, Room] = {}

app = FastAPI(title="GestureArena")


@app.get("/health")
def health() -> dict[str, Any]:
    return {"ok": True, "rooms": len(rooms)}


async def send(pl: Player | None, msg: BaseModel) -> None:
    if pl is None:
        return
    try:
        await pl.ws.send_text(msg.model_dump_json())
    except Exception:  # noqa: BLE001 - a dead peer must not break the sender; its own handler cleans up
        pass


async def broadcast(room: Room, msg: BaseModel) -> None:
    for pl in list(room.players.values()):
        await send(pl, msg)


def new_code() -> str:
    while True:
        code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(5))
        if code not in rooms:
            return code


def check_seals(pl: Player, seals: list[str], t: float) -> p.RejectReason | None:
    """The cast must be spelled by the most recent seal events, at human-possible speed."""
    n = len(seals)
    if len(pl.seals) < n:
        return "seal_order"
    tail = list(pl.seals)[-n:]
    if [s for s, _ in tail] != seals or t - tail[-1][1] > LOCK["interSealGapMs"] + SEAL_SLACK_MS:
        return "seal_order"
    for (_, a), (_, b) in zip(tail, tail[1:]):
        gap = b - a
        if gap < LOCK["minServerSealGapMs"] or gap > LOCK["interSealGapMs"] + SEAL_SLACK_MS:
            return "seal_timing"
    return None


# ---- sim → wire -------------------------------------------------------------------------------


def advance(room: Room) -> None:
    """Steps the sim up to the current server time, so inputs land on the right tick."""
    b = room.battle
    if b is None:
        return
    target = now_ms() - room.t0
    while b.winner is None and b.t + c.STEP_MS <= target + 1e-6:
        c.step(b)


def hidden_from(b: c.Battle, owner: str, viewer: str, t: float) -> bool:
    return owner != viewer and c.has(b.fighters[owner], "mist", t)


def fighter_view(f: c.Fighter, t: float, own: bool) -> p.FighterView:
    return p.FighterView(
        hp=f.hp,
        chakra=round(f.chakra, 2),
        holds=list(f.holds),
        statuses={k: v for k, v in f.statuses.items() if v > t},
        cooldowns={k: v for k, v in f.cooldowns.items() if v > t} if own else {},
        wall_hp=f.wall_hp,
        x=f.x,
        move=f.move,
        jump_at=None if math.isinf(f.jump_at) else f.jump_at,
        jump_base=f.jump_base,
        dash_until=None if math.isinf(f.dash_until) else f.dash_until,
        dash_dir=f.dash_dir,
        wall_x=f.wall_x,
    )


def wire_shot(s: c.Shot, b: c.Battle, viewer: str) -> p.WireShot:
    hide = hidden_from(b, s.owner, viewer, b.t)
    return p.WireShot(
        id=s.id, owner=s.owner, tech=None if hide else s.tech["id"], delivery=s.tech["delivery"], hit=s.hit,
        launch_at=s.launch_at, speed=None if math.isinf(s.speed) else s.speed, x0=s.x0, weight=s.weight,
        nature=None if hide else s.nature, reflected=s.reflected, launched=s.launched,
    )


def wire_event(e: dict[str, Any], b: c.Battle, viewer: str) -> dict[str, Any]:
    """Shots become ids (their details went out in `spawn`); a cast under Mist loses its technique."""
    kind = e["type"]
    if kind == "cast":
        return {**e, "tech": None if hidden_from(b, e["slot"], viewer, e["t"]) else e["tech"]["id"]}
    if kind == "collide":
        return {**e, "winner": e["winner"].id if e["winner"] else None, "losers": [s.id for s in e["losers"]]}
    if kind == "launch":
        return {**e, "shot": e["shot"].id, "x0": e["shot"].x0}  # where it actually left from
    if "shot" in e:
        return {**e, "shot": e["shot"].id}
    return e


async def flush(room: Room, force: bool = False) -> None:
    b = room.battle
    if b is None:
        return
    t = now_ms()
    spawn = [s for s in b.shots if s.id >= room.next_shot]
    # Walking and dashing don't force ticks: clients extrapolate positions from move intent and the
    # dash window, and the 100 ms heartbeat corrects any drift.
    if not (force or b.events or spawn or t - room.last_tick >= STATE_EVERY_MS):
        return
    events, b.events = b.events, []
    if spawn:
        room.next_shot = spawn[-1].id + 1
    room.last_tick = t
    for slot, pl in list(room.players.items()):
        await send(pl, p.Tick(
            t=b.t,
            fighters={s: fighter_view(f, b.t, s == slot) for s, f in b.fighters.items()},
            spawn=[wire_shot(s, b, slot) for s in spawn],
            events=[wire_event(e, b, slot) for e in events],
        ))
    if b.winner is not None and room.battle is b:
        room.battle = None
        for pl in room.players.values():
            pl.ready = False
        await broadcast(room, p.MatchEnd(winner=None if b.winner == "draw" else b.winner, reason="ko"))


async def run_match(room: Room) -> None:
    while room.battle is not None:
        advance(room)
        await flush(room)
        await asyncio.sleep(c.STEP_MS / 1000)


# ---- handlers ---------------------------------------------------------------------------------


async def handle_cast(room: Room, pl: Player, msg: p.Cast) -> None:
    t = now_ms()
    advance(room)
    b = room.battle
    if b is None:
        reason: str | None = "not_in_match"
    else:
        reason = c.can_cast(b, pl.slot, msg.technique)
        if reason == "over":
            reason = "not_in_match"
        elif reason is None:
            reason = check_seals(pl, c.TECH[msg.technique]["seals"], t)
    pl.seals.clear()  # a seal sequence is spent whether the cast lands or not

    if reason is not None or b is None:
        await send(pl, p.CastRejected(seq=msg.seq, reason=reason or "not_in_match"))
        return
    c.cast(b, pl.slot, msg.technique)
    await send(pl, p.CastAccepted(technique=msg.technique, seq=msg.seq))
    await flush(room)


async def handle_hold(room: Room, pl: Player, msg: p.Hold) -> None:
    advance(room)
    if room.battle is None:
        return
    if c.set_hold(room.battle, pl.slot, msg.kind, msg.active) and msg.active:
        name = c.HOLD_TECH[msg.kind]["name"]
        await send(pl, p.Error(code="hold_rejected", message=f"{name} isn't available right now"))
    await flush(room)


async def handle_move(room: Room, pl: Player, msg: p.Move | p.Dash | p.Jump) -> None:
    advance(room)
    b = room.battle
    if b is None:
        return
    if isinstance(msg, p.Move):
        reason = c.set_move(b, pl.slot, msg.dir)
    elif isinstance(msg, p.Dash):
        reason = c.dash(b, pl.slot, msg.dir)
    else:
        reason = c.jump(b, pl.slot)
    if reason and reason != "over" and not isinstance(msg, p.Move):
        await send(pl, p.Error(code="move_rejected", message=reason))
    await flush(room, force=reason is None)  # an intent change goes out at once so both clients extrapolate from it


async def start_match_if_ready(room: Room) -> None:
    players = list(room.players.values())
    if room.battle is not None or len(players) < 2 or not all(pl.ready and pl.natures for pl in players):
        return
    p1, p2 = room.players["p1"], room.players["p2"]
    room.battle = c.create_battle(list(p1.natures or ()), list(p2.natures or ()), {"p1": p1.style, "p2": p2.style})
    room.t0 = room.last_tick = now_ms()
    room.next_shot = 1
    for pl in players:
        pl.seals.clear()
    await broadcast(room, p.MatchStart(server_ts=room.t0, natures={"p1": list(p1.natures or ()), "p2": list(p2.natures or ())}, styles={"p1": p1.style, "p2": p2.style}))
    room.task = asyncio.create_task(run_match(room))


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    room: Room | None = None
    me: Player | None = None
    try:
        while True:
            raw = await ws.receive_text()
            try:
                msg = p.client_message.validate_json(raw)
            except ValidationError as e:
                await ws.send_text(p.Error(code="bad_message", message=e.errors()[0]["msg"]).model_dump_json())
                continue

            if isinstance(msg, p.Ping):
                await ws.send_text(p.Pong(t0=msg.t0, server_ts=now_ms()).model_dump_json())
            elif isinstance(msg, (p.CreateRoom, p.JoinRoom)):
                if room is not None:
                    await ws.send_text(p.Error(code="already_in_room", message="Leave this room first.").model_dump_json())
                    continue
                if isinstance(msg, p.CreateRoom):
                    room = Room(code=new_code())
                    rooms[room.code] = room
                    me = Player(ws=ws, slot="p1")
                    room.players["p1"] = me
                    await send(me, p.RoomCreated(code=room.code, you="p1"))
                else:
                    target = rooms.get(msg.code.upper())
                    if target is None or len(target.players) >= 2:
                        reason = "No room with that code." if target is None else "That room is full."
                        await ws.send_text(p.Error(code="join_failed", message=reason).model_dump_json())
                        continue
                    room = target
                    slot: p.PlayerSlot = "p2" if "p1" in room.players else "p1"
                    me = Player(ws=ws, slot=slot)
                    room.players[slot] = me
                    for pl in room.players.values():
                        await send(pl, p.RoomJoined(code=room.code, you=pl.slot, players=sorted(room.players)))
            elif room is None or me is None:
                await ws.send_text(p.Error(code="no_room", message="Create or join a room first.").model_dump_json())
            elif isinstance(msg, p.SelectLoadout):
                if room.in_match:
                    await send(me, p.Error(code="in_match", message="Loadouts lock when the match starts."))
                else:
                    me.natures = msg.natures
                    me.style = msg.style
            elif isinstance(msg, p.Ready):
                me.ready = True
                await start_match_if_ready(room)
            elif isinstance(msg, p.Seal):
                if room.in_match:
                    t = now_ms()
                    me.seals.append((msg.seal, t))
                    advance(room)
                    hidden = room.battle is not None and c.has(room.battle.fighters[me.slot], "mist", room.battle.t)
                    shown = None if hidden else msg.seal
                    await send(room.opponent(me.slot), p.OppSeal(seal=shown, server_ts=t))
            elif isinstance(msg, p.Cast):
                await handle_cast(room, me, msg)
            elif isinstance(msg, p.Hold):
                await handle_hold(room, me, msg)
            elif isinstance(msg, (p.Move, p.Dash, p.Jump)):
                await handle_move(room, me, msg)
    except WebSocketDisconnect:
        pass
    finally:
        if room is not None and me is not None:
            room.players.pop(me.slot, None)
            opp = room.opponent(me.slot)
            if opp is not None:
                await send(opp, p.OpponentLeft())
                if room.in_match:
                    await send(opp, p.MatchEnd(winner=opp.slot, reason="forfeit"))
                opp.ready = False
            room.battle = None  # stops run_match
            if not room.players:
                rooms.pop(room.code, None)


# Production: the built client from the same origin. Defined last so /health and /ws win.
STATIC = Path(os.environ.get("STATIC_DIR") or Path(__file__).resolve().parent.parent / "client" / "dist")
mimetypes.add_type("application/wasm", ".wasm")  # MediaPipe streams its wasm and needs this exact type


@app.get("/{path:path}", include_in_schema=False)
def client_files(path: str) -> FileResponse:
    root = STATIC.resolve()
    f = (root / path).resolve()
    if not f.is_relative_to(root) or not f.is_file():
        f = root / "index.html"  # client-side routes like /battle
    if not f.is_file():
        raise HTTPException(404)
    return FileResponse(f)
