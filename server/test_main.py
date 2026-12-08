import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

import main

Msg = dict[str, Any]


@pytest.fixture
def clock(monkeypatch):
    """Server time under test control, so seal timing is deterministic."""
    t = [1000.0]
    monkeypatch.setattr(main, "now_ms", lambda: t[0])
    main.rooms.clear()
    return t


@pytest.fixture
def client():
    # One shared event loop for all sockets, like uvicorn in production.
    with TestClient(main.app) as c:
        yield c


def recv_until(ws, type_: str) -> Msg:
    while True:
        msg = ws.receive_json()
        if msg["type"] == type_:
            return msg


def open_match(client, natures1=("fire", "water"), natures2=("wind", "earth"), style1=None):
    """Yields two sockets in a started match."""
    a = client.websocket_connect("/ws")
    b = client.websocket_connect("/ws")
    ws1, ws2 = a.__enter__(), b.__enter__()
    ws1.send_json({"type": "create_room"})
    code = recv_until(ws1, "room_created")["code"]
    ws2.send_json({"type": "join_room", "code": code.lower()})
    assert recv_until(ws2, "room_joined")["you"] == "p2"
    assert recv_until(ws1, "room_joined")["players"] == ["p1", "p2"]
    ws1.send_json({"type": "select_loadout", "natures": list(natures1), "style": style1})
    ws2.send_json({"type": "select_loadout", "natures": list(natures2)})
    ws1.send_json({"type": "ready"})
    ws2.send_json({"type": "ready"})
    recv_until(ws1, "match_start")
    open_match.last_start = recv_until(ws2, "match_start")
    return (a, ws1), (b, ws2)


def weave(ws, clock, seals, gap=150.0):
    for s in seals:
        clock[0] += gap
        ws.send_json({"type": "seal", "seal": s, "client_ts": clock[0]})
        # The server runs in another thread; a ping round trip guarantees the seal was stamped
        # before the clock moves again (messages on one socket are handled in order).
        ws.send_json({"type": "ping", "t0": 0})
        recv_until(ws, "pong")


def cast(ws, technique, seq=1) -> Msg:
    ws.send_json({"type": "cast", "technique": technique, "seq": seq, "client_ts": 0})
    while True:
        msg = ws.receive_json()
        if msg["type"] in ("cast_accepted", "cast_rejected"):
            return msg


def close(*conns):
    for cm, _ in conns:
        cm.__exit__(None, None, None)


def test_rooms_join_and_full(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    with client.websocket_connect("/ws") as ws3:
        code = next(iter(main.rooms))
        ws3.send_json({"type": "join_room", "code": code})
        assert recv_until(ws3, "error")["code"] == "join_failed"
        ws3.send_json({"type": "join_room", "code": "ZZZZZ"})
        assert recv_until(ws3, "error")["message"] == "No room with that code."
    close((a, ws1), (b, ws2))


def recv_tick(ws, pred) -> Msg:
    """Next tick whose content satisfies pred."""
    while True:
        msg = recv_until(ws, "tick")
        if pred(msg):
            return msg


def has_event(kind):
    return lambda m: any(e["type"] == kind for e in m["events"])


def test_cast_runs_through_the_sim_and_lands(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    weave(ws1, clock, ["rat"])
    assert cast(ws1, "needle") == {"type": "cast_accepted", "technique": "needle", "seq": 1}
    assert recv_until(ws2, "opp_seal")["seal"] == "rat"
    tick = recv_tick(ws2, has_event("cast"))
    assert tick["spawn"][0]["tech"] == "needle" and tick["spawn"][0]["speed"] == pytest.approx(1.6)
    assert tick["fighters"]["p1"]["chakra"] == pytest.approx(90, abs=0.1)
    assert tick["fighters"]["p1"]["cooldowns"] == {}  # never the opponent's cooldowns

    clock[0] += 800  # needle crosses 1200 px at 1.6 px/ms in 750 ms; the room's tick loop notices
    hit = next(e for e in recv_tick(ws2, has_event("hit"))["events"] if e["type"] == "hit")
    assert hit == {"type": "hit", "shot": tick["spawn"][0]["id"], "target": "p2", "damage": 6, "block": "none", "t": pytest.approx(900, abs=17)}
    close((a, ws1), (b, ws2))


def test_multi_hit_spawns_each_hit(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    weave(ws1, clock, ["tiger", "monkey"])
    assert cast(ws1, "ember_volley")["type"] == "cast_accepted"
    shots = recv_tick(ws1, lambda m: m["spawn"])["spawn"]
    assert [s["hit"] for s in shots] == [0, 1, 2]
    assert [round(y["launch_at"] - x["launch_at"]) for x, y in zip(shots, shots[1:])] == [80, 80]
    close((a, ws1), (b, ws2))


def test_ko_ends_the_match(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    next(iter(main.rooms.values())).battle.fighters["p2"].hp = 5
    weave(ws1, clock, ["rat"])
    cast(ws1, "needle")
    clock[0] += 800
    assert recv_until(ws2, "match_end") == {"type": "match_end", "winner": "p1", "reason": "ko"}
    weave(ws1, clock, ["monkey"])
    assert cast(ws1, "palm_burst", seq=2)["reason"] == "not_in_match"
    close((a, ws1), (b, ws2))


@pytest.mark.parametrize(
    ("seals", "gap", "reason"),
    [
        ([], 150, "seal_order"),  # no seals at all
        (["tiger", "snake", "rat"], 150, "seal_order"),  # wrong order
        (["snake", "tiger", "rat"], 40, "seal_timing"),  # faster than a human can weave
        (["snake", "tiger", "rat"], main.LOCK["interSealGapMs"] + main.SEAL_SLACK_MS + 150, "seal_timing"),  # too slow between seals
    ],
)
def test_rejects_unweaved_casts(client, clock, seals, gap, reason):
    (a, ws1), (b, ws2) = open_match(client)
    weave(ws1, clock, seals, gap)
    assert cast(ws1, "cinder_lance") == {"type": "cast_rejected", "seq": 1, "reason": reason}
    close((a, ws1), (b, ws2))


def test_rejects_out_of_loadout_cooldown_and_chakra(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    weave(ws1, clock, ["hare", "rat"])
    assert cast(ws1, "gale_slice")["reason"] == "not_in_loadout"  # wind isn't in fire + water

    weave(ws1, clock, ["rat"])
    assert cast(ws1, "needle")["type"] == "cast_accepted"
    weave(ws1, clock, ["rat"])
    assert cast(ws1, "needle", seq=2)["reason"] == "cooldown"

    # 100 - 10 (needle) + regen is short of the 100 an ultimate needs.
    weave(ws1, clock, ["snake", "ram", "monkey", "boar", "tiger"])
    assert cast(ws1, "vermilion_phoenix", seq=3)["reason"] == "chakra"
    close((a, ws1), (b, ws2))


def test_mist_hides_seals_and_technique_from_opponent(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    weave(ws1, clock, ["horse", "snake", "ram"])
    assert cast(ws1, "mist_shroud")["type"] == "cast_accepted"
    weave(ws1, clock, ["snake", "monkey"])
    assert cast(ws1, "tide_shot", seq=2)["technique"] == "tide_shot"  # the caster still sees it

    raw: list[str] = []
    while True:
        text = ws2.receive_text()
        raw.append(text)
        msg = json.loads(text)
        if msg["type"] == "tick" and msg["spawn"]:
            break
    assert "tide_shot" not in "".join(raw)
    assert msg["spawn"][0]["tech"] is None and msg["spawn"][0]["nature"] is None
    assert next(e for e in msg["events"] if e["type"] == "cast")["tech"] is None
    seals = [json.loads(r)["seal"] for r in raw if '"opp_seal"' in r]
    assert seals[-2:] == [None, None]
    close((a, ws1), (b, ws2))


def test_guard_hold_costs_chakra_and_sets_cooldown(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    ws1.send_json({"type": "hold", "kind": "guard", "active": True, "client_ts": 0})
    f = recv_tick(ws1, has_event("hold"))["fighters"]["p1"]
    assert f["holds"] == ["guard"] and f["chakra"] == pytest.approx(92)
    clock[0] += 1000  # 1 s of guard: +6 regen, -8 drain
    ws1.send_json({"type": "hold", "kind": "guard", "active": False, "client_ts": 0})
    f = recv_tick(ws1, lambda m: has_event("hold")(m) and not m["fighters"]["p1"]["holds"])["fighters"]["p1"]
    assert f["chakra"] == pytest.approx(90, abs=0.1)
    assert f["cooldowns"]["wing_guard"] == pytest.approx(3000, abs=17)  # sim time: released at ~1000
    close((a, ws1), (b, ws2))


def test_bad_messages_are_rejected_not_fatal(client, clock):
    with client.websocket_connect("/ws") as ws:
        ws.send_text("not json")
        assert recv_until(ws, "error")["code"] == "bad_message"
        ws.send_json({"type": "cast", "technique": "needle", "seq": 1, "client_ts": 0, "damage": 999})
        assert recv_until(ws, "error")["code"] == "bad_message"
        ws.send_json({"type": "select_loadout", "natures": ["fire", "fire"]})
        assert recv_until(ws, "error")["code"] == "bad_message"
        ws.send_json({"type": "ping", "t0": 5})
        assert recv_until(ws, "pong") == {"type": "pong", "t0": 5, "server_ts": clock[0]}


def test_disconnect_forfeits_the_match(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    # Send the close frame like a browser tab closing; exiting the test context right away
    # would cancel the server task before its cleanup runs, which uvicorn never does.
    ws1.close(1000)
    recv_until(ws2, "opponent_left")
    assert recv_until(ws2, "match_end") == {"type": "match_end", "winner": "p2", "reason": "forfeit"}
    ws2.close(1000)
    client.portal.call(lambda: None)  # wait one loop turn so the server's cleanup has run
    a.__exit__(None, None, None)
    b.__exit__(None, None, None)
    assert main.rooms == {}


def test_move_walks_the_fighter_and_dash_cooldown_is_reported(client, clock):
    (a, ws1), (b, ws2) = open_match(client)
    ws1.send_json({"type": "move", "dir": 1, "client_ts": 0})
    clock[0] += 1000  # p1 walks toward p2 at 260 px/s from x = 200
    tick = recv_tick(ws2, lambda m: m["fighters"]["p1"]["x"] > 400)
    assert tick["fighters"]["p1"]["x"] == pytest.approx(460, abs=10)
    ws1.send_json({"type": "move", "dir": 0, "client_ts": 0})
    ws1.send_json({"type": "dash", "dir": 1, "client_ts": 0})
    recv_tick(ws1, has_event("move"))
    ws1.send_json({"type": "dash", "dir": 1, "client_ts": 0})  # still on its 1.2 s cooldown
    assert recv_until(ws1, "error") == {"type": "error", "code": "move_rejected", "message": "cooldown"}
    close((a, ws1), (b, ws2))


def test_style_reaches_the_match_and_unlocks_its_technique():
    with TestClient(main.app) as client:
        (a, ws1), (b, ws2) = open_match(client, style1="swift")
        try:
            assert open_match.last_start["styles"] == {"p1": "swift", "p2": None}
            room = next(iter(main.rooms.values()))
            assert "body_flicker" in room.battle.fighters["p1"].techniques
            assert "body_flicker" not in room.battle.fighters["p2"].techniques
        finally:
            a.__exit__(None, None, None)
            b.__exit__(None, None, None)


def test_serves_the_built_client_with_spa_fallback(tmp_path, monkeypatch, client):
    (tmp_path / "index.html").write_text("<html>app</html>", encoding="utf-8")
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "app.js").write_text("js", encoding="utf-8")
    (tmp_path / "w.wasm").write_bytes(b"\0asm")
    monkeypatch.setattr(main, "STATIC", tmp_path)
    assert client.get("/assets/app.js").text == "js"
    assert client.get("/battle").text == "<html>app</html>"  # client-side route
    assert client.get("/w.wasm").headers["content-type"] == "application/wasm"
    assert client.get("/..%2F..%2Fmain.py").text == "<html>app</html>"  # no escaping the static root
    assert client.get("/health").json()["ok"] is True
