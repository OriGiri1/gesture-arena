"""Checks that the exported model matches scikit-learn, and writes the fixture that the
client's classifier.test.ts uses to check the TypeScript forward pass the same way."""

import json
from pathlib import Path

import numpy as np
import pytest

import train

FIXTURE = train.ROOT / "client" / "src" / "cv" / "model" / "mlp-parity.fixture.json"


def synthetic(n_per_class: int = 30, seed: int = 0):
    rng = np.random.default_rng(seed)
    labels = train.class_labels()
    centers = rng.normal(0, 1, (len(labels), train.FEATURE_DIM))
    X = np.concatenate([c + rng.normal(0, 0.3, (n_per_class, train.FEATURE_DIM)) for c in centers])
    y = np.repeat(labels, n_per_class)
    # The browser feeds float32 features; keep the fixture exactly representable.
    return X.astype(np.float32).astype(np.float64), y


def test_export_matches_predict_proba_and_writes_ts_fixture():
    X, y = synthetic()
    mean, scale = train.standardizer(X)
    clf = train.make_classifier((16, 8), seed=1).fit((X - mean) / scale, y)
    model = train.export_model(clf, mean, scale)

    inputs = X[::37][:12]
    expected = clf.predict_proba((inputs - mean) / scale)
    assert np.abs(train.forward(model, inputs) - expected).max() < 1e-12
    assert model["classes"] == sorted(model["classes"])  # sklearn order, which the TS side reads from the file

    FIXTURE.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE.write_text(
        json.dumps({"model": model, "inputs": inputs.tolist(), "probs": expected.tolist()}), encoding="utf-8"
    )


def _write_dataset(folder: Path, person: str, X, y, version=train.FEATURE_VERSION):
    samples = [{"label": str(lbl), "features": x.tolist(), "mirrored": x.tolist(), "hands": []} for x, lbl in zip(X, y)]
    data = {"featureVersion": version, "featureDim": train.FEATURE_DIM, "person": person, "samples": samples}
    (folder / f"seals-{person}.json").write_text(json.dumps(data), encoding="utf-8")


def test_end_to_end_two_people(tmp_path):
    X, y = synthetic(n_per_class=12)
    half = len(X) // 2
    order = np.random.default_rng(3).permutation(len(X))
    _write_dataset(tmp_path, "a", X[order[:half]], y[order[:half]])
    _write_dataset(tmp_path, "b", X[order[half:]], y[order[half:]])
    out = tmp_path / "out" / "model.json"

    assert train.main(["--datasets", str(tmp_path), "--out", str(out), "--hidden", "16"]) == 0
    model = json.loads(out.read_text(encoding="utf-8"))
    assert model["featureDim"] == train.FEATURE_DIM
    assert len(model["classes"]) == 13
    Xl, _, groups, sessions = train.load_datasets(tmp_path)
    assert len(Xl) == 2 * len(X)  # mirrored copies included
    assert set(groups) == {"a", "b"}
    assert set(sessions) == {"seals-a", "seals-b"}


def test_rejects_old_feature_version(tmp_path):
    X, y = synthetic(n_per_class=2)
    _write_dataset(tmp_path, "old", X, y, version=0)
    with pytest.raises(SystemExit, match="Re-record"):
        train.load_datasets(tmp_path)


def test_seal_templates_pick_the_most_typical_frame(tmp_path):
    hand = lambda x: [[x, 0.5, 0.0]] * 21
    feats = lambda v: [v] * train.FEATURE_DIM
    samples = [
        {"label": "rat", "features": feats(0.0), "mirrored": feats(0.0), "hands": [hand(0.1)]},
        {"label": "rat", "features": feats(1.0), "mirrored": feats(1.0), "hands": [hand(0.2)]},  # closest to mean 1.0
        {"label": "rat", "features": feats(2.0), "mirrored": feats(2.0), "hands": [hand(0.3)]},
        {"label": "idle", "features": feats(5.0), "mirrored": feats(5.0), "hands": [hand(0.9)]},
    ]
    data = {"featureVersion": 1, "featureDim": train.FEATURE_DIM, "frameSize": [640, 320], "samples": samples}
    (tmp_path / "s.json").write_text(json.dumps(data), encoding="utf-8")
    tpl = train.seal_templates(tmp_path)
    assert list(tpl) == ["rat"]  # idle has no guide pose
    assert tpl["rat"]["hands"][0][0] == [0.4, 0.5]  # x scaled by the 2:1 aspect


def test_gate_exports_per_seal_and_rejects_far_inputs():
    X, y = synthetic()
    mean, scale = train.standardizer(X)
    Z = (X - mean) / scale
    gate = train.fit_gate(Z, y)
    assert set(gate) == set(train.class_labels()) - {"idle"}
    rat = gate["rat"]
    assert not train.gated(gate, rat["center"][None, :], np.array(["rat"]))[0]
    assert train.gated(gate, rat["center"][None, :] + 50, np.array(["rat"]))[0]
    clf = train.make_classifier((16, 8), seed=1).fit(Z, y)
    model = train.export_model(clf, mean, scale, gate)
    assert len(model["gate"]["rat"]["center"]) == train.FEATURE_DIM


def test_drops_one_hand_seal_frames_with_a_second_hand(tmp_path):
    two = [0.0] * train.FEATURE_DIM
    two[train.HAND_DIM] = 1  # slot 1 present
    samples = [
        {"label": "rat", "features": two, "mirrored": two, "hands": []},  # dropped: Rat is one-handed
        {"label": "boar", "features": two, "mirrored": two, "hands": []},  # kept: Boar needs two hands
        {"label": "idle", "features": two, "mirrored": two, "hands": []},  # kept: idle can be anything
    ]
    data = {"featureVersion": train.FEATURE_VERSION, "featureDim": train.FEATURE_DIM, "samples": samples}
    (tmp_path / "s.json").write_text(json.dumps(data), encoding="utf-8")
    _, y, _, _ = train.load_datasets(tmp_path)
    assert sorted(set(y)) == ["boar", "idle"]


def test_count_locks_needs_a_streak_of_one_confident_seal():
    n = train.LOCK_FRAMES
    pred = np.array(["rat"] * n + ["idle"] + ["rat"] * (n - 1) + ["ox"] + ["ox"] * n * 2)
    conf = np.ones(len(pred), dtype=bool)
    assert train.count_locks(pred, conf) == 2  # first rat run, then one ox run (a long run locks once)
    conf[1] = False
    assert train.count_locks(pred, conf) == 1
