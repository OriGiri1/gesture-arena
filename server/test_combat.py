"""Runs shared/combat-vectors.json against the Python sim: the same file the client's combat.test.ts runs."""

import json
from pathlib import Path

import pytest

import combat as c

VECTORS = json.loads((Path(__file__).resolve().parent.parent / "shared" / "combat-vectors.json").read_text(encoding="utf-8"))["vectors"]


@pytest.mark.parametrize("v", VECTORS, ids=[v["name"] for v in VECTORS])
def test_vector(v):
    b = c.create_battle(v["natures"]["p1"], v["natures"]["p2"], v.get("styles"), v.get("scrolls"))
    rejects: dict[str, str] = {}
    actions = v["actions"]
    nxt = 0

    def until(t: float) -> None:
        nonlocal nxt
        while b.t < t - 1e-6:
            # Actions fire on the first tick at or after their time, exactly like the TS runner.
            while nxt < len(actions) and actions[nxt]["t"] <= b.t + 1e-6:
                a = actions[nxt]
                if "cast" in a:
                    r = c.cast(b, a["slot"], a["cast"])
                elif "move" in a:
                    r = c.set_move(b, a["slot"], a["move"])
                elif "dash" in a:
                    r = c.dash(b, a["slot"], a["dash"])
                elif a.get("jump"):
                    r = c.jump(b, a["slot"])
                else:
                    r = c.set_hold(b, a["slot"], a["hold"], a.get("active", True))
                if r:
                    rejects[str(nxt)] = r
                nxt += 1
            c.step(b, c.STEP_MS)

    for cp in v["checkpoints"]:
        until(cp["t"])
        for slot in ("p1", "p2"):
            exp = cp.get(slot)
            if not exp:
                continue
            f = b.fighters[slot]
            if "hp" in exp:
                assert f.hp == pytest.approx(exp["hp"], abs=1e-6), f"{slot} hp at {cp['t']}"
            if "chakra" in exp:
                assert f.chakra == pytest.approx(exp["chakra"], abs=0.05), f"{slot} chakra at {cp['t']}"
            if "holds" in exp:
                assert sorted(f.holds) == sorted(exp["holds"])
            if "x" in exp:
                assert f.x == pytest.approx(exp["x"], abs=0.5), f"{slot} x at {cp['t']}"
    assert rejects == v.get("rejects", {})


def test_ko_declares_winner():
    b = c.create_battle(["fire", "water"], ["wind", "earth"])
    b.fighters["p2"].hp = 5
    assert c.cast(b, "p1", "needle") is None
    for _ in range(60):
        c.step(b)
    assert b.winner == "p1"
    assert c.can_cast(b, "p1", "palm_burst") == "over"
