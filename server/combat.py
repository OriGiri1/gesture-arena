"""Python port of client/src/game/sim/combat.ts: the server's authoritative combat simulation.

Kept line-for-line close to the TypeScript so the two stay easy to diff; shared/combat-vectors.json
pins both (test_combat.py here, combat.test.ts on the client). Change one, change both.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

SKILLS: dict[str, Any] = json.loads((Path(__file__).resolve().parent.parent / "shared" / "skills.json").read_text(encoding="utf-8"))

Slot = Literal["p1", "p2"]
HoldKind = Literal["charge", "guard"]

LANE: float = SKILLS["lane"]["distancePx"]  # spawn gap
ARENA: dict[str, float] = SKILLS["arena"]
ARENA_W: float = ARENA["widthPx"]
SPAWN_X = (ARENA_W - LANE) / 2
WALL_HALF = 20
STEP_MS = 1000 / 60
MAX_HP: float = SKILLS["resources"]["hp"]
MAX_CHAKRA: float = SKILLS["resources"]["chakra"]
REGEN_PER_MS: float = SKILLS["resources"]["chakraRegenPerS"] / 1000
ADVANTAGE: float = SKILLS["natureAdvantageMultiplier"]
EXPOSED_MULT = 1.5
NATURE_IDS = {n["id"] for n in SKILLS["natures"]}
BEATS = {n["id"]: n["beats"] for n in SKILLS["natures"]}
TECH: dict[str, dict[str, Any]] = {t["id"]: t for t in SKILLS["techniques"]}
HOLD_TECH: dict[str, dict[str, Any]] = {"charge": TECH["gather_chakra"], "guard": TECH["wing_guard"]}
TAILWIND: float = TECH["tailwind"]["effect"]["amount"]
STATIC_DELAY: float = TECH["static_field"]["effect"]["amount"]
STYLES: dict[str, dict[str, Any]] = {s["id"]: s for s in SKILLS["styles"]}
SCROLLS: dict[str, dict[str, Any]] = {s["id"]: s for s in SKILLS["scrolls"]}
AFTERIMAGE_MS = 1500  # how long a Phantom dash's afterimage waits to take a projectile


def combine_mods(style: str | None, scrolls: list[str] | tuple[str, ...] = ()) -> dict[str, float]:
    """A Style's mods with any Scrolls stacked on top. Multipliers multiply; the rest add."""
    m = {"walk": 1.0, "jumps": 1, "knockback": 1.0, "dashInvulnMs": 0, "range": 1.0, "regenPerS": 0, "gapMs": 0}
    for src in [STYLES[style]["mods"] if style else {}, *(SCROLLS[i]["mods"] for i in scrolls)]:
        for k in ("walk", "knockback", "range"):
            m[k] *= src.get(k, 1)
        for k in ("jumps", "dashInvulnMs", "regenPerS", "gapMs"):
            m[k] += src.get(k, 0)
    return m


def other(s: Slot) -> Slot:
    return "p2" if s == "p1" else "p1"


def facing(s: str) -> int:
    """World direction toward the opponent. Fighters never cross, so it's fixed per slot."""
    return 1 if s == "p1" else -1


def nature_of(t: dict) -> str | None:
    return t["set"] if t["set"] in NATURE_IDS else None


def beats(a: str | None, b: str | None) -> bool:
    return a is not None and b is not None and BEATS.get(a) == b


@dataclass
class Fighter:
    slot: Slot
    natures: list[str]
    techniques: frozenset[str]
    hp: float = MAX_HP
    chakra: float = MAX_CHAKRA
    cooldowns: dict[str, float] = field(default_factory=dict)
    statuses: dict[str, float] = field(default_factory=dict)
    holds: dict[str, None] = field(default_factory=dict)  # dict as an insertion-ordered set, like JS Set
    guard_since: float = 0
    wall_hp: float = 0
    heal_per_ms: float = 0
    x: float = 0  # world x in px; p1 is always left of p2
    move: int = 0  # -1 | 0 | 1, relative: +1 toward the opponent
    dash_until: float = -math.inf
    dash_dir: int = 0  # world direction of the current dash
    dash_ready_at: float = 0
    jump_at: float = -math.inf
    jump_base: float = 0  # height the current jump started from (a double jump starts in the air)
    jumps_used: int = 0
    wall_x: float = 0  # world x of this fighter's Bedrock Wall while it stands
    style: str | None = None
    dash_kind: str = "invulnerable"  # what a dash grants: invulnerable | armor | afterimage
    mods: dict[str, float] = field(default_factory=combine_mods)


@dataclass
class Shot:
    id: int
    owner: Slot
    tech: dict[str, Any]
    hit: int
    launch_at: float
    speed: float  # px per ms; inf for beams
    x0: float  # world x the shot left from (the owner's x at launch)
    weight: float
    nature: str | None
    reflected: bool = False
    launched: bool = False
    alive: bool = True


@dataclass
class Battle:
    fighters: dict[str, Fighter]
    t: float = 0
    shots: list[Shot] = field(default_factory=list)
    next_id: int = 1
    events: list[dict[str, Any]] = field(default_factory=list)
    winner: str | None = None


def has(f: Fighter, s: str, t: float) -> bool:
    return f.statuses.get(s, -math.inf) > t


def new_fighter(slot: Slot, natures: list[str], style: str | None = None, scrolls: list[str] | tuple[str, ...] = ()) -> Fighter:
    sets = {"basic", "universal", *natures, *([style] if style else [])}
    return Fighter(
        slot=slot, natures=list(natures), techniques=frozenset(t["id"] for t in SKILLS["techniques"] if t["set"] in sets),
        x=SPAWN_X if slot == "p1" else SPAWN_X + LANE,
        style=style, dash_kind=STYLES[style]["dash"] if style else "invulnerable", mods=combine_mods(style, scrolls),
    )


def height_of(f: Fighter, t: float) -> float:
    """Height above the ground in px: a parabola over the jump's airtime, eased down from where a double jump began."""
    p = (t - f.jump_at) / ARENA["jumpMs"]
    return f.jump_base * (1 - p) + 4 * ARENA["jumpApexPx"] * p * (1 - p) if 0 < p < 1 else 0.0


def create_battle(p1: list[str], p2: list[str], styles: dict[str, str | None] | None = None, scrolls: dict[str, list[str]] | None = None) -> Battle:
    styles, scrolls = styles or {}, scrolls or {}
    return Battle(fighters={
        "p1": new_fighter("p1", p1, styles.get("p1"), scrolls.get("p1", ())),
        "p2": new_fighter("p2", p2, styles.get("p2"), scrolls.get("p2", ())),
    })


def set_status(b: Battle, f: Fighter, status: str, until: float) -> None:
    f.statuses[status] = until
    b.events.append({"type": "status", "slot": f.slot, "status": status, "until": until, "t": b.t})


def drop_hold(b: Battle, f: Fighter, kind: str) -> None:
    if kind not in f.holds:
        return
    del f.holds[kind]
    tech = HOLD_TECH[kind]
    if tech.get("cooldownMs"):
        f.cooldowns[tech["id"]] = b.t + tech["cooldownMs"]
    b.events.append({"type": "hold", "slot": f.slot, "kind": kind, "active": False, "t": b.t})


def can_move(f: Fighter, t: float) -> bool:
    return not has(f, "stun", t) and not has(f, "flinch", t)


def clamp_positions(b: Battle) -> None:
    """Keeps both fighters inside the arena, at least minGapPx apart, and on their side of any Bedrock Wall."""
    p1, p2 = b.fighters["p1"], b.fighters["p2"]
    lo, hi = ARENA["wallMarginPx"], ARENA_W - ARENA["wallMarginPx"]
    p1.x = min(max(p1.x, lo), hi - ARENA["minGapPx"])
    p2.x = min(max(p2.x, lo + ARENA["minGapPx"]), hi)
    overlap = ARENA["minGapPx"] - (p2.x - p1.x)
    if overlap > 0:
        p1.x -= overlap / 2
        p2.x += overlap / 2
        if p1.x < lo:
            p2.x += lo - p1.x
            p1.x = lo
        if p2.x > hi:
            p1.x -= p2.x - hi
            p2.x = hi
    if has(p1, "wall_absorb", b.t):
        p1.x = min(p1.x, p1.wall_x - WALL_HALF)
        p2.x = max(p2.x, p1.wall_x + WALL_HALF)
    if has(p2, "wall_absorb", b.t):
        p2.x = max(p2.x, p2.wall_x + WALL_HALF)
        p1.x = min(p1.x, p2.wall_x - WALL_HALF)


def set_move(b: Battle, slot: Slot, direction: int) -> str | None:
    """Walk intent; held until changed."""
    if b.winner is not None:
        return "over"
    b.fighters[slot].move = direction
    return None


def dash(b: Battle, slot: Slot, direction: int) -> str | None:
    """A short burst along the floor with brief invulnerability. direction is relative: +1 toward the opponent."""
    f = b.fighters[slot]
    t = b.t
    if b.winner is not None:
        return "over"
    if not can_move(f, t):
        return "silenced"
    if f.dash_ready_at > t:
        return "cooldown"
    f.dash_dir = direction * facing(slot)
    f.dash_until = t + ARENA["dashMs"]
    f.dash_ready_at = t + ARENA["dashCooldownMs"]
    if f.dash_kind == "armor":
        set_status(b, f, "armor", f.dash_until)
    else:
        set_status(b, f, "invulnerable", max(f.statuses.get("invulnerable", 0), t + ARENA["dashInvulnMs"] + f.mods["dashInvulnMs"]))
    if f.dash_kind == "afterimage":
        set_status(b, f, "decoy", max(f.statuses.get("decoy", 0), t + AFTERIMAGE_MS))
    b.events.append({"type": "move", "slot": slot, "kind": "dash", "t": t})
    return None


def jump(b: Battle, slot: Slot) -> str | None:
    """Airborne for jumpMs: ground waves pass underneath. Drops guard and charge."""
    f = b.fighters[slot]
    t = b.t
    if b.winner is not None:
        return "over"
    if not can_move(f, t):
        return "silenced"
    airborne = has(f, "midair", t)
    if airborne and f.jumps_used >= f.mods["jumps"]:
        return "airborne"
    f.jump_base = height_of(f, t)
    f.jumps_used = f.jumps_used + 1 if airborne else 1
    f.jump_at = t
    set_status(b, f, "midair", t + ARENA["jumpMs"])
    drop_hold(b, f, "guard")
    drop_hold(b, f, "charge")
    b.events.append({"type": "move", "slot": slot, "kind": "jump", "t": t})
    return None


def walk_speed(f: Fighter, t: float) -> float:
    """Walking speed in px/ms right now (0 when it can't walk)."""
    if f.move == 0 or not can_move(f, t) or has(f, "anchor", t):
        return 0.0
    speed = (ARENA["walkForwardPxS"] if f.move > 0 else ARENA["walkBackPxS"]) / 1000 * f.mods["walk"]
    if has(f, "tailwind", t):
        speed *= ARENA["tailwindWalkMultiplier"]
    if has(f, "static", t):
        speed *= ARENA["staticWalkMultiplier"]
    return speed


def move_fighters(b: Battle, dt: float) -> None:
    t = b.t
    for f in (b.fighters["p1"], b.fighters["p2"]):
        # The dash covers exactly dashPx: only the part of this step inside the dash window moves.
        dash_from = max(t - dt, f.dash_until - ARENA["dashMs"])
        dash_to = min(t, f.dash_until)
        if dash_to > dash_from:
            f.x += f.dash_dir * ARENA["dashPx"] / ARENA["dashMs"] * (dash_to - dash_from)
        else:
            f.x += f.move * facing(f.slot) * walk_speed(f, t) * dt
    clamp_positions(b)


def can_cast(b: Battle, slot: Slot, tech_id: str) -> str | None:
    """Why `slot` can't cast `tech_id` right now, or None if it can. Does not change state."""
    f = b.fighters[slot]
    tech = TECH.get(tech_id)
    if b.winner is not None:
        return "over"
    if tech is None or tech["delivery"] == "hold":
        return "unknown_technique"
    if tech_id not in f.techniques:
        return "not_in_loadout"
    if has(f, "silence", b.t) or has(f, "stun", b.t):
        return "silenced"
    if f.cooldowns.get(tech_id, 0) > b.t:
        return "cooldown"
    if f.chakra < tech["chakra"]:
        return "chakra"
    return None


def cast(b: Battle, slot: Slot, tech_id: str) -> str | None:
    reason = can_cast(b, slot, tech_id)
    if reason:
        return reason
    f = b.fighters[slot]
    tech = TECH[tech_id]
    t = b.t
    f.chakra -= tech["chakra"]
    f.cooldowns[tech_id] = t + tech["cooldownMs"] * (0.7 if has(f, "tailwind", t) else 1)
    b.events.append({"type": "cast", "slot": slot, "tech": tech, "t": t})

    effect = tech.get("effect") or {}
    delivery = tech["delivery"]
    if delivery in ("projectile", "ground", "beam"):
        start = t + tech.get("telegraphMs", 0) + (STATIC_DELAY if has(f, "static", t) else 0)
        if delivery == "beam":
            speed = math.inf
        else:
            speed = (tech.get("speed", 1000) * ((1 + TAILWIND) if has(f, "tailwind", t) else 1)) / 1000
        for i in range(tech.get("hits", 1)):
            b.shots.append(Shot(
                id=b.next_id, owner=slot, tech=tech, hit=i, launch_at=start + i * tech.get("hitIntervalMs", 0), speed=speed,
                x0=f.x, weight=tech.get("weight", 1), nature=nature_of(tech),
            ))
            b.next_id += 1
    elif delivery == "self":
        until = t + effect.get("durationMs", 0)
        kind = effect.get("type")
        if kind in ("invulnerable", "decoy", "wall_destroy", "tailwind", "mist", "anchor", "substitute"):
            set_status(b, f, kind, until)
        elif kind == "blink":
            pass  # pure movement: movePx below
        elif kind == "full_block_burn":
            set_status(b, f, "full_block", until)
        elif kind == "wall_absorb":
            f.wall_hp = effect.get("amount", 0)
            f.wall_x = f.x + facing(slot) * ARENA["wallOffsetPx"]
            set_status(b, f, "wall_absorb", until)
            clamp_positions(b)  # a wall rising on the opponent shoves them back
        elif kind == "heal":
            f.heal_per_ms = effect.get("amount", 0) / effect.get("durationMs", 1)
            set_status(b, f, "heal", until)
        else:
            raise ValueError(f"{tech['id']}: unhandled self effect {kind}")
        if effect.get("movePx"):
            f.x += facing(slot) * effect["movePx"]
            clamp_positions(b)
            b.events.append({"type": "move", "slot": slot, "kind": "blink", "t": t})
    elif delivery == "debuff":
        if effect.get("type") != "static":
            raise ValueError(f"{tech['id']}: unhandled debuff {effect.get('type')}")
        set_status(b, b.fighters[other(slot)], "static", t + effect.get("durationMs", 0))
    else:
        raise ValueError("holds go through set_hold")
    return None


def set_hold(b: Battle, slot: Slot, kind: str, active: bool) -> str | None:
    f = b.fighters[slot]
    if not active:
        drop_hold(b, f, kind)
        return None
    tech = HOLD_TECH[kind]
    if b.winner is not None:
        return "over"
    if kind in f.holds:
        return None
    if has(f, "silence", b.t) or has(f, "stun", b.t):
        return "silenced"
    if f.cooldowns.get(tech["id"], 0) > b.t:
        return "cooldown"
    if f.chakra < tech["chakra"]:
        return "chakra"
    f.chakra -= tech["chakra"]
    f.holds[kind] = None
    if kind == "guard":
        f.guard_since = b.t
    b.events.append({"type": "hold", "slot": slot, "kind": kind, "active": True, "t": b.t})
    return None


def travel(s: Shot, t: float) -> float:
    """Distance travelled from the owner, in px."""
    if s.speed == math.inf:
        return math.inf if t >= s.launch_at else 0
    return max(0.0, (t - s.launch_at) * s.speed)


def shot_x(s: Shot, t: float) -> float:
    """World x of a shot."""
    return s.x0 + facing(s.owner) * min(ARENA_W, travel(s, t))


def reached(b: Battle, s: Shot, t: float) -> bool:
    """Whether a launched shot has reached the target where it stands now. Beams arrive at once."""
    return math.isinf(s.speed) or facing(s.owner) * (shot_x(s, t) - b.fighters[other(s.owner)].x) >= 0


def collide(b: Battle, a: Shot, c: Shot) -> None:
    if beats(a.nature, c.nature):
        winner: Shot | None = a
    elif beats(c.nature, a.nature):
        winner = c
    else:
        winner = a if a.weight > c.weight else c if c.weight > a.weight else None
    losers = [a, c] if winner is None else [c if winner is a else a]
    for s in losers:
        s.alive = False
    b.events.append({"type": "collide", "winner": winner, "losers": losers, "x": shot_x(a, b.t), "t": b.t})


def resolve_hit(b: Battle, s: Shot) -> None:
    t = b.t
    tech = s.tech
    target = b.fighters[other(s.owner)]
    attacker = b.fighters[s.owner]

    def hit(damage: float, block: str) -> None:
        b.events.append({"type": "hit", "shot": s, "target": target.slot, "damage": damage, "block": block, "t": t})

    s.alive = False
    if has(target, "invulnerable", t):
        return hit(0, "dodge")
    if has(target, "substitute", t):
        # Substitution: a log takes the hit and the caster reappears further back.
        target.statuses.pop("substitute", None)
        target.x -= facing(target.slot) * TECH["substitution"]["effect"].get("amount", 0)
        clamp_positions(b)
        b.events.append({"type": "move", "slot": target.slot, "kind": "blink", "t": t})
        return hit(0, "substitute")
    if tech["delivery"] == "ground" and has(target, "midair", t):
        return hit(0, "dodge")  # jumped over it
    if not tech.get("ignoresBarrier"):
        if has(target, "wall_destroy", t) and tech["delivery"] == "projectile":
            return hit(0, "wall")
        if has(target, "full_block", t):
            burn = TECH["ash_veil"]["effect"].get("amount", 0)
            if s.hit == 0 and not s.reflected:
                attacker.hp -= burn
                b.events.append({"type": "burn", "slot": attacker.slot, "damage": burn, "t": t})
            return hit(0, "full_block")
        if has(target, "decoy", t) and tech["delivery"] == "projectile":
            target.statuses.pop("decoy", None)
            return hit(0, "decoy")

    damage: float = tech.get("damage", 0)
    block = "none"
    if any(beats(s.nature, n) for n in target.natures):
        damage *= ADVANTAGE
    if has(attacker, "anchor", t):
        damage *= TECH["anchor_stance"]["effect"].get("amount", 1)
    if has(target, "armor", t):
        damage *= 0.5
    if abs(target.x - s.x0) < ARENA["pointBlankPx"]:
        damage *= ARENA["pointBlankMultiplier"]

    if "guard" in target.holds and not tech.get("ignoresGuard"):
        guard = HOLD_TECH["guard"]["hold"]
        if tech.get("guardPierceMultiplier"):
            damage *= tech["guardPierceMultiplier"]
            block = "pierce"
        elif t - target.guard_since <= guard["parryWindowMs"] and tech["delivery"] == "projectile" and not s.reflected:
            b.shots.append(replace(s, id=b.next_id, owner=target.slot, launch_at=t, x0=target.x, reflected=True, launched=True, alive=True))
            b.next_id += 1
            b.events.append({"type": "parry", "shot": s, "by": target.slot, "t": t})
            return None
        else:
            damage *= 1 - guard["blockRatio"]
            block = "guard"
    if "charge" in target.holds:
        damage *= HOLD_TECH["charge"]["hold"]["damageTakenMultiplier"]
    if has(target, "exposed", t):
        damage *= EXPOSED_MULT

    if not tech.get("ignoresBarrier") and has(target, "wall_absorb", t) and target.wall_hp > 0:
        absorbed = min(damage, target.wall_hp)
        target.wall_hp -= absorbed
        damage -= absorbed
        if target.wall_hp <= 0:
            target.statuses.pop("wall_absorb", None)
        if damage == 0:
            return hit(0, "wall")

    target.hp -= damage
    if damage > 0:
        target.statuses.pop("heal", None)
    hit(damage, block)

    # Heavy clean hits shove the target back; light multi-hit volleys don't, or a Squall would cross the arena.
    shove = 0 if has(target, "anchor", t) or has(target, "armor", t) else target.mods["knockback"]
    if damage > 0 and block != "guard" and s.weight >= ARENA["knockbackMinWeight"] and shove > 0:
        target.x += facing(s.owner) * s.weight * ARENA["knockbackPerWeightPx"] * shove
        clamp_positions(b)
        b.events.append({"type": "move", "slot": target.slot, "kind": "knockback", "t": t})

    # Status effects land only on a clean or piercing hit; Guard stops them.
    e = tech.get("effect")
    if block == "guard" or not e:
        return None
    if e["type"] == "silence":
        set_status(b, target, "silence", t + e.get("durationMs", 0))
        drop_hold(b, target, "charge")
        if tech.get("interruptsWindup"):
            interrupt_windups(b, target.slot)
    elif e["type"] == "flinch":
        set_status(b, target, "flinch", t + e.get("durationMs", 0))
        drop_hold(b, target, "guard")
        drop_hold(b, target, "charge")
    elif e["type"] == "stun":
        set_status(b, target, "stun", t + e.get("durationMs", 0))
        drop_hold(b, target, "guard")
        drop_hold(b, target, "charge")
    elif e["type"] == "drain":
        target.chakra = max(0.0, target.chakra - e.get("amount", 0))
    return None


def interrupt_windups(b: Battle, slot: Slot) -> None:
    hit_any = False
    for s in b.shots:
        if s.owner == slot and s.alive and not s.launched and s.tech.get("ultimate"):
            s.alive = False
            hit_any = True
    if hit_any:
        b.events.append({"type": "interrupt", "slot": slot, "t": b.t})


def step(b: Battle, dt: float = STEP_MS) -> None:
    """Advances the battle by dt ms."""
    if b.winner is not None:
        return
    b.t += dt
    t = b.t

    for f in (b.fighters["p1"], b.fighters["p2"]):
        rate = REGEN_PER_MS + f.mods["regenPerS"] / 1000
        for k in f.holds:
            rate += HOLD_TECH[k]["hold"]["chakraPerS"] / 1000
        f.chakra = min(MAX_CHAKRA, max(0.0, f.chakra + rate * dt))
        if "guard" in f.holds and f.chakra <= 0:
            drop_hold(b, f, "guard")
        if has(f, "heal", t):
            f.hp = min(MAX_HP, f.hp + f.heal_per_ms * dt)

    move_fighters(b, dt)

    for s in b.shots:
        if s.alive and not s.launched and t >= s.launch_at:
            s.launched = True
            s.x0 = b.fighters[s.owner].x  # shots leave from where the caster stands at release
            b.events.append({"type": "launch", "shot": s, "t": t})

    # Mid-air: only projectiles collide (beams are instant, ground waves pass underneath).
    flying = [s for s in b.shots if s.alive and s.launched and s.tech["delivery"] == "projectile"]
    for a in flying:
        if a.owner != "p1" or not a.alive:
            continue
        for c in flying:
            if c.owner != "p2" or not c.alive or not a.alive:
                continue
            if shot_x(a, t) >= shot_x(c, t):
                collide(b, a, c)

    for s in b.shots:
        if not s.alive or not s.launched:
            continue
        rng = s.tech["range"] * b.fighters[s.owner].mods["range"] if s.tech.get("range") else ARENA_W
        if reached(b, s, t) and abs(b.fighters[other(s.owner)].x - s.x0) <= rng:
            resolve_hit(b, s)
        elif travel(s, t) > rng:
            s.alive = False
            b.events.append({"type": "expire", "shot": s, "t": t})
    b.shots = [s for s in b.shots if s.alive]

    p1, p2 = b.fighters["p1"], b.fighters["p2"]
    if p1.hp <= 0 or p2.hp <= 0:
        b.winner = "draw" if p1.hp <= 0 and p2.hp <= 0 else "p2" if p1.hp <= 0 else "p1"
        b.events.append({"type": "ko", "winner": b.winner, "t": t})
