"""Train the seal classifier from Trainer exports and write the browser model.

    python train.py                      # datasets/*.json -> client/src/cv/model/gesture-mlp.json
    python train.py --datasets other/ --out /tmp/model.json

Each dataset file is one person's recording session from /trainer. Every sample carries
features for the frame and for its x-mirrored copy, so the model learns both hands without
a Python port of the normalizer. With 2+ people, recall is reported leave-one-person-out,
which is the honest number for players who never recorded.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from sklearn.metrics import classification_report, confusion_matrix, recall_score
from sklearn.model_selection import LeaveOneGroupOut
from sklearn.neural_network import MLPClassifier

ROOT = Path(__file__).resolve().parent.parent
SKILLS = ROOT / "shared" / "skills.json"
DEFAULT_DATASETS = Path(__file__).resolve().parent / "datasets"
DEFAULT_OUT = ROOT / "client" / "src" / "cv" / "model" / "gesture-mlp.json"

FEATURE_VERSION = 1  # must match FEATURE_VERSION in client/src/cv/landmarkNormalizer.ts
FEATURE_DIM = 175
HAND_DIM = 85  # slot 1 starts here; its first value is the "present" flag
MIN_RECALL = 0.93
LOCK = json.loads(SKILLS.read_text(encoding="utf-8"))["lock"]
MIN_CONFIDENCE, LOCK_FRAMES, DETECT_HZ = LOCK["minConfidence"], LOCK["frames"], LOCK["detectHz"]
GATE_PERCENTILE = 98  # 95 rejected 58% of held-out Dragon frames; 98 keeps every seal lockable
GATE_SPREAD_FLOOR = 0.3  # features near-constant inside one seal would otherwise blow up distances


def class_labels() -> list[str]:
    skills = json.loads(SKILLS.read_text(encoding="utf-8"))
    return [s["id"] for s in skills["seals"]] + ["idle"]


def one_hand_seals() -> set[str]:
    skills = json.loads(SKILLS.read_text(encoding="utf-8"))
    return {s["id"] for s in skills["seals"] if s["hands"] == 1}


def load_datasets(folder: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Returns X (n, 175), y labels, groups (person per row), sessions (file per row).
    Mirrored copies are included, right after their original."""
    files = sorted(folder.glob("*.json"))
    if not files:
        raise SystemExit(f"No dataset files in {folder}. Record some in /trainer and save them here.")
    known = set(class_labels())
    one_hand = one_hand_seals()
    dropped: dict[str, int] = {}
    X: list[list[float]] = []
    y: list[str] = []
    groups: list[str] = []
    sessions: list[str] = []
    for path in files:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data.get("featureVersion") != FEATURE_VERSION or data.get("featureDim") != FEATURE_DIM:
            raise SystemExit(
                f"{path.name} uses feature version {data.get('featureVersion')} / dim {data.get('featureDim')}; "
                f"this pipeline expects {FEATURE_VERSION} / {FEATURE_DIM}. Re-record it."
            )
        person = str(data.get("person") or path.stem)
        for s in data["samples"]:
            if s["label"] not in known:
                raise SystemExit(f"{path.name}: unknown label {s['label']!r}")
            # A second hand (or a tracker ghost) on a one-hand seal teaches the wrong pose.
            if s["label"] in one_hand and s["features"][HAND_DIM] == 1:
                dropped[s["label"]] = dropped.get(s["label"], 0) + 1
                continue
            for vec in (s["features"], s["mirrored"]):
                if len(vec) != FEATURE_DIM:
                    raise SystemExit(f"{path.name}: a sample has {len(vec)} features, expected {FEATURE_DIM}")
                X.append(vec)
                y.append(s["label"])
                groups.append(person)
                sessions.append(path.stem)
    if dropped:
        print(f"Dropped one-hand seal frames that had a second hand in view: {dropped}")
    return np.asarray(X, dtype=np.float64), np.asarray(y), np.asarray(groups), np.asarray(sessions)


def standardizer(X: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    mean = X.mean(axis=0)
    scale = X.std(axis=0)
    scale[scale < 1e-8] = 1.0  # constant features (e.g. an always-empty slot) pass through
    return mean, scale


def make_classifier(hidden: tuple[int, ...], seed: int) -> MLPClassifier:
    return MLPClassifier(
        hidden_layer_sizes=hidden,
        activation="relu",
        alpha=1e-4,
        max_iter=600,
        early_stopping=True,
        n_iter_no_change=20,
        random_state=seed,
    )


def fit_gate(Z: np.ndarray, y: np.ndarray) -> dict[str, dict]:
    """Per seal (not idle), in standardized space: center, per-axis spread and the radius that holds
    GATE_PERCENTILE% of its own rows. The browser reads a seal outside its radius as idle."""
    gate = {}
    for label in sorted(set(str(v) for v in y) - {"idle"}):
        A = Z[y == label]
        center = A.mean(axis=0)
        spread = A.std(axis=0) + GATE_SPREAD_FLOOR
        radius = float(np.percentile(np.linalg.norm((A - center) / spread, axis=1), GATE_PERCENTILE))
        gate[label] = {"center": center, "spread": spread, "radius": radius}
    return gate


def gated(gate: dict[str, dict], Z: np.ndarray, pred: np.ndarray) -> np.ndarray:
    """True where the predicted seal sits outside its gate radius."""
    out = np.zeros(len(pred), dtype=bool)
    for label, g in gate.items():
        rows = pred == label
        out[rows] = np.linalg.norm((Z[rows] - g["center"]) / g["spread"], axis=1) > g["radius"]
    return out


def export_model(clf: MLPClassifier, mean: np.ndarray, scale: np.ndarray, gate: dict[str, dict] | None = None) -> dict:
    """Serializes to the format read by client/src/cv/classifier.ts (row-major W[i*out+j])."""
    if len(clf.classes_) < 3:
        # sklearn switches to a single logistic output for 2 classes; the TS runtime expects softmax.
        raise SystemExit("Need at least 3 classes with samples to export a softmax model.")
    return {
        "featureVersion": FEATURE_VERSION,
        "featureDim": FEATURE_DIM,
        "classes": [str(c) for c in clf.classes_],
        "mean": mean.tolist(),
        "scale": scale.tolist(),
        "layers": [
            {"in": int(W.shape[0]), "out": int(W.shape[1]), "W": W.ravel(order="C").tolist(), "b": b.tolist()}
            for W, b in zip(clf.coefs_, clf.intercepts_)
        ],
        **({"gate": {
            label: {"center": np.round(g["center"], 4).tolist(), "spread": np.round(g["spread"], 4).tolist(), "radius": round(g["radius"], 4)}
            for label, g in gate.items()
        }} if gate else {}),
    }


def forward(model: dict, x: np.ndarray) -> np.ndarray:
    """NumPy mirror of the TS forward pass, used to check the export."""
    h = (x - np.asarray(model["mean"])) / np.asarray(model["scale"])
    layers = model["layers"]
    for k, layer in enumerate(layers):
        W = np.asarray(layer["W"]).reshape(layer["in"], layer["out"])
        h = h @ W + np.asarray(layer["b"])
        if k < len(layers) - 1:
            h = np.maximum(h, 0)
    h = np.exp(h - h.max(axis=-1, keepdims=True))
    return h / h.sum(axis=-1, keepdims=True)


def evaluate(X: np.ndarray, y: np.ndarray, groups: np.ndarray, hidden: tuple[int, ...], seed: int) -> dict[str, float]:
    people = np.unique(groups)
    if len(people) >= 2:
        print(f"Leave-one-person-out over {len(people)} people")
        splits = LeaveOneGroupOut().split(X, y, groups)
    else:
        # Neighbouring video frames are near-duplicates, so a random split leaks. Hold out the last
        # 20% of each class in recording order instead (rows are already in recording order).
        print("Only one person recorded: holding out the last 20% of each seal's recording. Record 3+ people for a real number.")
        te_mask = np.zeros(len(y), dtype=bool)
        for label in np.unique(y):
            idx = np.flatnonzero(y == label)
            te_mask[idx[int(len(idx) * 0.8):]] = True
        splits = [(np.flatnonzero(~te_mask), np.flatnonzero(te_mask))]

    y_true: list[str] = []
    y_pred: list[str] = []
    false_locks = false_locks_gated = good = good_gated = 0
    for tr, te in splits:
        mean, scale = standardizer(X[tr])
        Ztr, Zte = (X[tr] - mean) / scale, (X[te] - mean) / scale
        clf = make_classifier(hidden, seed).fit(Ztr, y[tr])
        proba = clf.predict_proba(Zte)
        pred = clf.classes_[proba.argmax(axis=1)]
        y_true.extend(y[te])
        y_pred.extend(pred)
        # The gate's honest numbers: fit on the train split, judged on held-out frames.
        g = gated(fit_gate(Ztr, y[tr]), Zte, pred)
        fl = (y[te] == "idle") & (pred != "idle") & (proba.max(axis=1) >= MIN_CONFIDENCE)
        ok = (y[te] != "idle") & (pred == y[te])
        false_locks += int(fl.sum())
        false_locks_gated += int((fl & g).sum())
        good += int(ok.sum())
        good_gated += int((ok & g).sum())

    labels = sorted(str(v) for v in set(y))
    print(classification_report(y_true, y_pred, labels=labels, digits=3, zero_division=0))
    cm = confusion_matrix(y_true, y_pred, labels=labels)
    print("Confusion matrix (rows = true, cols = predicted):")
    print("       " + " ".join(f"{l[:6]:>6}" for l in labels))
    for label, row in zip(labels, cm):
        print(f"{label[:6]:>6} " + " ".join(f"{v:>6}" for v in row))
    if false_locks and good:
        print(
            f"Idle gate (held out): turns {false_locks_gated}/{false_locks} ({false_locks_gated / false_locks:.0%}) confident "
            f"idle->seal mistakes back into idle, and wrongly rejects {good_gated / good:.1%} of correctly read seal frames."
        )
    recalls = recall_score(y_true, y_pred, labels=labels, average=None, zero_division=0)
    return {label: float(r) for label, r in zip(labels, np.atleast_1d(recalls))}


def count_locks(pred: np.ndarray, confident: np.ndarray) -> int:
    """Seal locks the game would fire over consecutive frames: LOCK_FRAMES confident frames in a row of one seal.
    shortcut: ignores the lock's maxDroppedFrames tolerance (slightly undercounts), port pipeline.ts if it matters."""
    locks = run = 0
    for i in range(len(pred)):
        if not confident[i] or pred[i] == "idle":
            run = 0
        elif run and pred[i] == pred[i - 1]:
            run += 1
        else:
            run = 1
        if run == LOCK_FRAMES:
            locks += 1
    return locks


def idle_check(X: np.ndarray, y: np.ndarray, sessions: np.ndarray, hidden: tuple[int, ...], seed: int) -> None:
    """Idle is most of a fight, so idle read as a seal is the miss players feel. Scores idle frames the model
    never trained on two ways: the tail of the same session (what the report above does) and whole sessions
    left out. A big gap between them means the report above is optimistic."""
    idle = np.flatnonzero(y == "idle")
    idle_sessions = np.unique(sessions[idle])
    if len(idle_sessions) == 0:
        return
    tests = [("same session, last 20%", idle[int(len(idle) * 0.8):])]
    if len(idle_sessions) >= 2:  # with one, leaving it out leaves no idle to train on
        tests += [(f"unseen session {s}", np.flatnonzero((y == "idle") & (sessions == s))) for s in idle_sessions]
    print(f"\nIdle check ({len(idle_sessions)} sessions have idle; lock = {LOCK_FRAMES} confident frames in a row):")
    print(f"  {'held-out idle':<52} {'frames':>6} {'as seal':>8} {'conf':>6} {'gated':>6} {'locks':>6} {'/min':>6}  worst")
    for name, te in tests:
        tr = np.setdiff1d(np.arange(len(y)), te)
        mean, scale = standardizer(X[tr])
        Ztr, Zte = (X[tr] - mean) / scale, (X[te] - mean) / scale
        clf = make_classifier(hidden, seed).fit(Ztr, y[tr])
        proba = clf.predict_proba(Zte)
        pred = clf.classes_[proba.argmax(axis=1)]
        conf = proba.max(axis=1) >= MIN_CONFIDENCE
        passed = conf & ~gated(fit_gate(Ztr, y[tr]), Zte, pred)
        orig = slice(0, None, 2)  # every other row is the mirrored copy; the originals play back in recording order
        locks = count_locks(pred[orig], passed[orig])
        minutes = len(te) / 2 / DETECT_HZ / 60
        wrong = pred[pred != "idle"]
        labels, counts = np.unique(wrong, return_counts=True)
        worst = ", ".join(f"{labels[k]} {counts[k]}" for k in np.argsort(-counts)[:3]) or "-"
        print(
            f"  {name:<52} {len(te):>6} {np.mean(pred != 'idle'):>8.1%} {np.mean(conf & (pred != 'idle')):>6.1%} "
            f"{np.mean(passed & (pred != 'idle')):>6.1%} {locks:>6} {locks / minutes:>6.1f}  {worst}"
        )
    print("  as seal = any wrong read; conf = also >= minConfidence; gated = also passes the idle gate (what reaches the lock).")


def seal_templates(folder: Path) -> dict:
    """One representative pose per seal for the in-game guide: the recorded frame whose features
    sit closest to its class mean. Stored as 2D landmarks in frame coordinates (x scaled by aspect)."""
    by_label: dict[str, list[tuple[list[float], list, float]]] = {}
    for path in sorted(folder.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        w, h = (data.get("frameSize") or [640, 480])[:2]
        for s in data["samples"]:
            if s["label"] != "idle" and s.get("hands"):
                by_label.setdefault(s["label"], []).append((s["features"], s["hands"], w / h))
    out: dict[str, dict] = {}
    for label, rows in by_label.items():
        F = np.asarray([r[0] for r in rows], dtype=np.float64)
        best = int(np.argmin(np.linalg.norm(F - F.mean(axis=0), axis=1)))
        _, hands, aspect = rows[best]
        out[label] = {"hands": [[[round(p[0] * aspect, 4), round(p[1], 4)] for p in hand] for hand in hands]}
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--datasets", type=Path, default=DEFAULT_DATASETS)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--hidden", type=int, nargs="+", default=[64, 32])
    ap.add_argument("--seed", type=int, default=7)
    args = ap.parse_args(argv)
    hidden = tuple(args.hidden)

    X, y, groups, sessions = load_datasets(args.datasets)
    counts = {label: int((y == label).sum()) for label in class_labels()}
    print("Samples per class (incl. mirrored):", counts)
    missing = [k for k, v in counts.items() if v == 0]
    if missing:
        print(f"Warning: no samples for {', '.join(missing)}; the model won't recognize them.")

    recalls = evaluate(X, y, groups, hidden, args.seed)
    weak = {k: round(v, 3) for k, v in recalls.items() if v < MIN_RECALL}
    if weak:
        print(f"Below {MIN_RECALL:.0%} recall: {weak}. Record more varied samples or swap the pose for a spare.")
    idle_check(X, y, sessions, hidden, args.seed)

    mean, scale = standardizer(X)
    Z = (X - mean) / scale
    clf = make_classifier(hidden, args.seed).fit(Z, y)
    model = export_model(clf, mean, scale, fit_gate(Z, y))

    # The export must reproduce sklearn exactly, or the browser sees a different model.
    sample = X[: min(256, len(X))]
    drift = np.abs(forward(model, sample) - clf.predict_proba((sample - mean) / scale)).max()
    if drift > 1e-9:
        raise SystemExit(f"Export check failed: max probability drift {drift:.2e}")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(model, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {args.out} ({args.out.stat().st_size // 1024} KB). A running dev server reloads it automatically.")

    templates = seal_templates(args.datasets)
    tpl_path = args.out.parent / "seal-templates.json"
    tpl_path.write_text(json.dumps(templates, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {tpl_path} with guide poses for {len(templates)} seals.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
