"""WebSocket protocol. Mirrors client/src/net/protocol.ts one-to-one; both sides discriminate on `type`.

Timestamps: client_ts is client performance.now() ms; server_ts is server monotonic ms since startup.
Inside a match every `t` (and status/cooldown end times) is sim time: ms since match_start.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, field_validator

SealId = Literal["rat", "ox", "tiger", "hare", "dragon", "snake", "horse", "ram", "monkey", "bird", "dog", "boar"]
NatureId = Literal["fire", "wind", "lightning", "earth", "water"]
PlayerSlot = Literal["p1", "p2"]
StyleId = Literal["swift", "rooted", "phantom"]
HoldKind = Literal["charge", "guard"]
RejectReason = Literal[
    "not_in_match", "unknown_technique", "not_in_loadout", "chakra",
    "cooldown", "silenced", "seal_order", "seal_timing",
]


class _Msg(BaseModel):
    # Unknown fields are rejected so a mismatched client fails loudly instead of silently.
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---- client -> server ----
class CreateRoom(_Msg):
    type: Literal["create_room"]


class JoinRoom(_Msg):
    type: Literal["join_room"]
    code: Annotated[str, Field(min_length=5, max_length=5, pattern=r"^[A-Za-z]{5}$")]


class SelectLoadout(_Msg):
    type: Literal["select_loadout"]
    natures: tuple[NatureId, NatureId]
    style: StyleId | None = None  # Scrolls are PvE-only, so online loadouts carry none

    @field_validator("natures")
    @classmethod
    def distinct(cls, v: tuple[str, str]) -> tuple[str, str]:
        if v[0] == v[1]:
            raise ValueError("pick two different natures")
        return v


class Ready(_Msg):
    type: Literal["ready"]


class Seal(_Msg):
    type: Literal["seal"]
    seal: SealId
    client_ts: float


class Cast(_Msg):
    type: Literal["cast"]
    technique: Annotated[str, Field(max_length=64)]
    seq: Annotated[int, Field(ge=0)]
    client_ts: float


class Hold(_Msg):
    type: Literal["hold"]
    kind: HoldKind
    active: bool
    client_ts: float


class Move(_Msg):
    """Walk intent, held until changed. dir is relative: +1 toward the opponent."""

    type: Literal["move"]
    dir: Literal[-1, 0, 1]
    client_ts: float


class Dash(_Msg):
    type: Literal["dash"]
    dir: Literal[-1, 1]
    client_ts: float


class Jump(_Msg):
    type: Literal["jump"]
    client_ts: float


class Ping(_Msg):
    type: Literal["ping"]
    t0: float


ClientMessage = Annotated[
    Union[CreateRoom, JoinRoom, SelectLoadout, Ready, Seal, Cast, Hold, Move, Dash, Jump, Ping],
    Field(discriminator="type"),
]
client_message = TypeAdapter(ClientMessage)


# ---- server -> client ----
class FighterView(BaseModel):
    hp: float
    chakra: float
    holds: list[HoldKind]
    statuses: dict[str, float]
    cooldowns: dict[str, float]  # only your own; the opponent's would leak technique ids under Mist
    wall_hp: float
    x: float  # world px, arena 0..widthPx
    move: Literal[-1, 0, 1]  # walk intent, relative to facing
    jump_at: float | None  # sim time of the last jump (height is derived from it); None before the first
    jump_base: float = 0  # height a double jump started from
    dash_until: float | None = None  # with dash_dir, lets the client extrapolate a dash between ticks
    dash_dir: Literal[-1, 0, 1] = 0  # world direction
    wall_x: float


class WireShot(BaseModel):
    id: int
    owner: PlayerSlot
    tech: str | None  # None: hidden by Mist Shroud
    delivery: Literal["projectile", "ground", "beam"]
    hit: int
    launch_at: float
    speed: float | None  # px per ms; None for beams
    x0: float  # world x the shot left from (updated by the launch event's tick)
    weight: float
    nature: NatureId | None
    reflected: bool
    launched: bool


class RoomCreated(_Msg):
    type: Literal["room_created"] = "room_created"
    code: str
    you: PlayerSlot


class RoomJoined(_Msg):
    type: Literal["room_joined"] = "room_joined"
    code: str
    you: PlayerSlot
    players: list[PlayerSlot]


class MatchStart(_Msg):
    type: Literal["match_start"] = "match_start"
    server_ts: float
    natures: dict[PlayerSlot, list[NatureId]]
    styles: dict[PlayerSlot, StyleId | None] = {}


class Tick(_Msg):
    """Authoritative sim output since the last tick, redacted for its recipient. Sent on every
    change and at least every 100 ms."""

    type: Literal["tick"] = "tick"
    t: float
    fighters: dict[PlayerSlot, FighterView]
    spawn: list[WireShot]
    events: list[dict[str, Any]]


class OppSeal(_Msg):
    type: Literal["opp_seal"] = "opp_seal"
    seal: SealId | None
    server_ts: float


class CastAccepted(_Msg):
    """To the caster only; the opponent learns of the cast from the next tick."""

    type: Literal["cast_accepted"] = "cast_accepted"
    technique: str
    seq: int


class CastRejected(_Msg):
    type: Literal["cast_rejected"] = "cast_rejected"
    seq: int
    reason: RejectReason


class MatchEnd(_Msg):
    type: Literal["match_end"] = "match_end"
    winner: PlayerSlot | None
    reason: Literal["ko", "forfeit"]


class Pong(_Msg):
    type: Literal["pong"] = "pong"
    t0: float
    server_ts: float


class OpponentLeft(_Msg):
    type: Literal["opponent_left"] = "opponent_left"


class Error(_Msg):
    type: Literal["error"] = "error"
    code: str
    message: str


ServerMessage = Union[
    RoomCreated, RoomJoined, MatchStart, Tick, OppSeal, CastAccepted, CastRejected, MatchEnd, Pong, OpponentLeft, Error,
]
