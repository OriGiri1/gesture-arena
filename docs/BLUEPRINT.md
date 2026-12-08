# GestureArena blueprint

A browser fighting game played with hand seals in front of a webcam. Hand tracking runs entirely in the browser; only moves travel over the network.

Run it:

```
cd client && npm install && npm run dev        # http://localhost:5173/trainer
cd ml-pipeline && python train.py              # datasets/*.json -> client model (hot-reloads)
cd server && uvicorn main:app --reload         # ws://localhost:8000/ws
```

Tests: `cd client && npx tsc -b && npm test`, `cd server && pytest`, `cd ml-pipeline && pytest` (Python deps: `pip install -r server/requirements.txt -r ml-pipeline/requirements.txt`).

---

## 1. Game design & combat mechanics

### 1.1 Seals
Twelve zodiac seals, each redesigned so MediaPipe can see every finger (no interlocking). **Basic** seals cast on their own and never start a sequence; **weave** seals do nothing alone and chain into techniques. Classifier classes: the 12 seals plus `idle`.

| Seal | Kanji | Pose | Hands | Kind |
|---|---|---|---|---|
| Rat | 子 | index finger only, pointing up | 1 | basic: Needle |
| Ox | 丑 | horns: index + pinky extended | 1 | weave |
| Tiger | 寅 | index + middle extended, together | 1 | weave |
| Hare | 卯 | index + middle extended, spread in a V | 1 | weave |
| Dragon | 辰 | jaws: wrists touching, one hand up, one down, fingers half-curled | 2 | weave |
| Snake | 巳 | twin fangs: both hands index finger only, pointing up, side by side, not touching | 2 | weave |
| Horse | 午 | triangle: thumb tips and index tips touching | 2 | weave |
| Ram | 未 | OK sign | 1 | weave |
| Monkey | 申 | shaka: thumb + pinky out, other three curled | 1 | basic: Palm Burst |
| Bird | 酉 | wings: wrists crossed in an X, palms open | 2 | basic (hold): Wing Guard |
| Dog | 戌 | closed fist | 1 | basic (hold): Gather Chakra |
| Boar | 亥 | two fists stacked vertically | 2 | weave |

**Redesign (2026-12-08):** Monkey (open palm) and Snake (claw) were dropped and their data deleted. An open palm and a relaxed claw are what a resting hand looks like, so they kept firing from idle: Monkey recall 74% (read as idle 106×) and Snake was the second-biggest idle false lock. Shaka is at least 2 fingers away from every other one-hand seal. Single-hand space has no other such shape, so Snake became two-handed. Rule for any future pose: at least 2 fingers different from every seal with the same hand count, and never a shape a resting hand makes.

Spares if a pose fails: L-shape, three fingers, thumbs-up (each is 1 finger from an existing seal, so they're a last resort).

### 1.2 Recognition (anti-jitter + weaving FSM)
- **Lock:** softmax confidence ≥ 0.85 on 4 consecutive frames of the same label (detection pinned at 30 Hz, so 133 ms). One dropped frame is tolerated. A held pose fires once; the same seal re-fires only after the label changes.
- **Weave:** locked seals walk a trie of the player's loadout. Each next seal must lock within 2.0 s of the previous one (`lock.interSealGapMs`), so a 3-seal technique fits in about 4 s. A thin ring around the hand counts down the time left (Trainer, Dojo).
- **Idle gate:** the exported model stores, per seal, a centre, a per-axis spread and a radius (98th percentile of that seal's own frames, in standardized space). A prediction outside its seal's radius reads as idle: "doesn't look like any seal" means idle. `train.py` prints the gate's held-out cost each run (currently it catches 29% of confident idle→seal mistakes and costs 3.9% of good seal frames; at the 95th percentile it cost Dragon 58%).
- **Motion gate (Phase 2.5):** frames where the hand moves faster than the flick threshold (§1.6) push idle, so a dash or jump never locks a stray seal.
- **Prefix-free:** no technique sequence is a prefix of another (enforced by a test), so a completed sequence casts instantly with no wait.
- **Break:** a seal that doesn't continue the sequence resets it and is then treated as a fresh first seal, so input is never eaten. A stalled sequence fizzles and costs nothing.
- **Holds:** Bird and Dog start a hold only from an empty buffer. As the last seal of a sequence they're just seals.
- Your locked seals appear on your opponent's screen as stamps, so reading the opponent's weave is part of play.

### 1.3 Combat model
HP 100, chakra 100, regen 6/s. Today fighters stand at the ends of a 1200 px lane, so impact time = distance / speed and resolves the same on every machine.

**Side-view arena (Phase 2.5): fighters move.** Hand position moves the fighter and hand shape casts (§1.6).
- **Space:** the arena is 1600 px wide with 40 px walls. Fighters spawn 1200 px apart (x = 200 and x = 1400, today's lane, so every existing timing still holds) and always face each other. They keep a minimum 160 px gap and can't cross. Height y ≥ 0. All numbers live in `skills.json` → `arena`.
- **Walk:** 260 px/s forward, 200 px/s back.
- **Dash:** 480 px in 180 ms. The first 120 ms are invulnerable (reuses the `invulnerable` status). 1.2 s cooldown.
- **Jump:** 450 ms airtime, 140 px apex. Sets `midair`, which `interactionPriority` already lists. Jumping drops guard and charge holds. Casting in the air is allowed.
- **Shots:** a shot spawns at the owner's x and hits when it crosses the target's current x, if their heights overlap.
  - Heights: `high` (chest; the default for projectiles) and `low` (ground waves). A jump clears `low`.
  - New field `range`: a shot fades after this distance. Ranges sit above the 1200 spawn gap, so they only matter once someone backs off (one player at the wall makes a 1360 gap): Needle 1450, Palm Burst 1300, Stone Fist 1250; others unlimited.
  - Beams are instant within their `range` (Chain Current 1250).
- **Spacing rewards:**
  - Point-blank (gap < 400 px): ×1.15 damage.
  - Heavy hits (weight ≥ 2) knock the target back by weight × 50 px. Light multi-hit volleys don't, or a 12-hit Squall would push 600 px.
  - Stun, flinch and Heaven's Lattice also stop movement for their duration.
- **Determinism:** movement arrives as discrete inputs (`move{dir: -1|0|1}`, `dash{dir}`, `jump`), applied on the next 60 Hz tick and integrated in `step()`. Client, server `combat.py` and `combat-vectors.json` stay identical. WebSocket gains client messages `move`, `dash` and `jump`, and fighter `x, y` travel in `state`.

Nature cycle: **Fire > Wind > Lightning > Earth > Water > Fire** (+25% damage, and the advantaged projectile always wins a mid-air collision).

Basic counter loop: **Palm Burst > Needle** (heavier wins the collision) **> Wing Guard** (pierces ×1.5) **> Palm Burst** (blocks 80%; a perfect parry in the first 150 ms reflects it). Binding Script silences and interrupts charging and ultimate wind-ups.

Resolution order: invulnerability → barriers (Cyclone Wall, Bedrock Wall, Mirror Veil decoy) → mid-air collision (nature advantage, then weight) → guard/parry. Multi-hit techniques resolve each hit on its own. Static Field delays the target's launches by 200 ms everywhere: PvE, local and online.

### 1.4 Techniques
A loadout is 2 of the 5 natures. A player has 15 techniques: 4 basic + 3 universal + 2 × 4 from their natures. All numbers are in `shared/skills.json`.

| Set | Technique | Seals | Chakra | CD | Effect |
|---|---|---|---|---|---|
| Basic | Needle | Rat | 10 | 0.6 s | 6 dmg, 1600 px/s, weight 1, pierces guard ×1.5 |
| Basic | Palm Burst | Monkey | 15 | 1.0 s | 10 dmg, 900 px/s, weight 2 |
| Basic | Wing Guard (hold) | Bird | 8 + 8/s | 2 s | block 80%, 150 ms parry reflects |
| Basic | Gather Chakra (hold) | Dog | 0 | – | +30 chakra/s, take ×1.25 damage |
| Universal | Husk Step | Ram → Boar | 20 | 6 s | 0.5 s invulnerable dodge |
| Universal | Mirror Veil | Hare → Ram → Snake | 30 | 10 s | decoy absorbs the next projectile (4 s) |
| Universal | Binding Script | Snake → Ram → Rat | 30 | 8 s | 700 px/s, silences 1.5 s |
| Fire 火 | Ember Volley | Tiger → Monkey | 25 | 2.5 s | 3 × 6 dmg |
| Fire | Cinder Lance | Snake → Tiger → Rat | 40 | 6 s | 22 dmg, 1800 px/s, ignores guard |
| Fire | Ash Veil | Horse → Tiger → Bird | 30 | 10 s | 1.5 s full block, burns attacker 8 |
| Fire ult | Vermilion Phoenix | Snake → Ram → Monkey → Boar → Tiger | 100 | 25 s | 45 dmg, 0.6 s telegraph |
| Wind 風 | Gale Slice | Hare → Rat | 20 | 2 s | 9 dmg, 2000 px/s |
| Wind | Tailwind | Ox → Hare → Bird | 30 | 12 s | 5 s: +50% speed, −30% cooldowns |
| Wind | Cyclone Wall | Horse → Hare → Ox | 35 | 9 s | destroys incoming projectiles 2 s |
| Wind ult | Thousand-Blade Squall | Ox → Hare → Snake → Dragon → Rat | 100 | 25 s | 12 × 4 dmg |
| Lightning 雷 | Arc Dart | Ox → Rat | 20 | 2 s | 8 dmg, 0.3 s flinch |
| Lightning | Chain Current | Ox → Monkey → Hare | 35 | 6 s | 18 dmg beam after 0.25 s |
| Lightning | Static Field | Dragon → Ox | 25 | 10 s | enemy launches +200 ms for 3 s |
| Lightning ult | Heaven's Lattice | Ox → Dragon → Hare → Monkey → Rat | 100 | 25 s | 40 dmg + 1 s stun |
| Earth 土 | Stone Fist | Boar → Monkey | 25 | 3 s | 14 dmg, weight 3 |
| Earth | Bedrock Wall | Boar → Dragon | 30 | 10 s | wall absorbs 30 dmg, 4 s |
| Earth | Quake | Boar → Ox → Dog | 35 | 8 s | 14 dmg ground wave, ignores guard |
| Earth ult | Mountain's Verdict | Boar → Snake → Dragon → Ox → Horse | 100 | 25 s | 50 dmg, only Husk Step escapes |
| Water 水 | Tide Shot | Snake → Monkey | 20 | 2 s | 9 dmg, drains 10 chakra |
| Water | Mist Shroud | Horse → Snake → Ram | 30 | 12 s | 4 s: your seals and casts show as "?" |
| Water | Healing Spring | Ram → Snake → Bird | 40 | 15 s | heal 15 over 3 s |
| Water ult | Abyssal Torrent | Snake → Horse → Dragon → Ram → Boar | 100 | 25 s | 38 dmg, drains 30 chakra |

**Movement roles (Phase 2.5):**
- Husk Step becomes a 250 px backflip with its invulnerability.
- Tailwind also gives +25% walk speed.
- Bedrock Wall becomes a physical wall in front of you. It blocks movement and projectiles until broken.
- Quake is a `low` shot.
- Static Field also slows walking by 30%.
- Stone Fist and Tide Shot knock the target back.

### 1.5 PvE boss: the Ink Oni
Idle → Telegraph (its seals stamp into its own strip, 0.8 s) → Attack → Recover (1.0 s counter window, takes ×1.5). At 66% HP it gains a second nature. At 33% it weaves faster (0.5 s) and unlocks its ultimate. In Phase 2.5 it also moves: it holds its best range for its loadout, jumps when it reads a `low` shot, and dashes in to point-blank range while you charge chakra.

### 1.6 Hand controls: position moves, shape casts (Phase 2.5)
The 175-D features are wrist-relative and scale-normalized, so where a hand is in the frame never changes which seal it reads as. Position and shape are two independent channels, read from the same frame.

**Anchor**
- The middle knuckle `h[9]` (the midpoint for two hands), measured inside the player's own half of the frame (the `splitHands` halves).
- Smoothed with an EMA.

**Movement mapping**
- **Walk:** horizontal zones relative to a calibrated rest point: back / stand / forward. Boundaries at ±0.12 of the half-width, with 0.03 hysteresis so it doesn't chatter.
- **Jump:** an up-flick, where the anchor rises faster than 1.6 frame-heights/s over 3 frames.
- **Dash:** a side-flick faster than 2.0 frame-widths/s, in that direction.

**Behaviour**
- Seals keep locking while walking. A flick pushes idle for its frames (the motion gate, §1.2).
- No hands means stand still.
- The Calibrate screen records the rest point.
- Dev fallback: arrow keys, Space for jump, Shift for dash.

**Where it lives:** `client/src/cv/motionReader.ts`, called per seat in the Fight's tracker callback next to `readHands`. It emits move/dash/jump into the `Driver`, next to `cast` and `setHold`. The rest point is where Calibrate saw the hands held up (single-player seats); Local 2P uses the centre of each half.

### 1.7 Movesets: Styles (Phase 2.5)
A loadout becomes 2 natures + **1 Style**. A Style tunes base movement and adds one movement technique.

| Style | Base movement | Movement technique |
|---|---|---|
| Swift 疾 | walk +20%, double jump | **Body Flicker** (Tiger → Dog): blink 400 px forward |
| Rooted 岩 | walk −15%, immune to knockback, armored dash | **Anchor Stance** (Boar → Dog): 2 s rooted, can't be moved, +20% damage dealt |
| Phantom 影 | dash leaves an afterimage that eats one projectile | **Substitution** (Ram → Dog): if hit within 300 ms, swap for a log and blink 300 px back |

These sequences are proposals. Verify them with the prefix-free `buildTrie` test against every set before shipping. Dog as a last seal is just a seal; holds start only from an empty buffer.

### 1.8 Upgrades: Scrolls (PvE only; online stays fair)
After each boss win, pick 1 of 3 random Scrolls for the run:

| Scroll | Effect |
|---|---|
| Fleet Feet | walk +15% |
| Air Step | double jump |
| Shadow Dash | +60 ms dash invulnerability |
| Long Reach | shot range +20% |
| Quick Weave | weave gap +0.5 s |
| Iron Stance | knockback taken −50% |
| Second Wind | chakra regen +2/s |

---

## 2. Architecture

```
GestureArena/
  shared/skills.json            seals, natures, 27 techniques, lock rules (client + server read it)
  docs/BLUEPRINT.md
  client/                       Vite 8, React 19, TypeScript 7 strict, Tailwind 4, PixiJS 8 (Phase 2)
    scripts/fetch-mediapipe.mjs self-hosts the pinned wasm + hand_landmarker.task (postinstall)
    src/ui/tokens.css           Ink & Talisman tokens, Inter + Noto Serif JP
    src/shared/skills.ts        typed view of skills.json
    src/cv/handTracker.ts       camera + HandLandmarker (GPU, CPU fallback), 30 Hz detection
    src/cv/landmarkNormalizer.ts  175-D invariant features (allocation-free)
    src/cv/classifier.ts        MLP forward pass from JSON, hot-reloaded by Vite
    src/cv/comboStateMachine.ts lock debouncer + prefix-free weaving FSM
    src/cv/motionReader.ts      (Phase 2.5) hand position → move / dash / jump
    src/net/protocol.ts         WebSocket message types
    src/routes/Trainer.tsx      data collector + live prediction + seal strip
    src/game/…, routes/{Title,Calibrate,Loadout,Battle,Dojo,Results,Lobby}.tsx   (Phase 2–3)
  ml-pipeline/train.py          per-person datasets → MLP(64,32) → client/src/cv/model/gesture-mlp.json
  server/main.py, protocol.py   FastAPI rooms + authoritative cast validation; combat.py in Phase 3
```

### Data flow

```
 ┌──────────────────────────── browser (each player) ────────────────────────────┐
 │ webcam ─► HandLandmarker ─► normalizer ─► MLP ─► lock debouncer ─► weave FSM   │
 │  (video never leaves)   21×3 ×2 hands   175-D   13 probs   seal events   casts │
 │                                                                      │         │
 │        PvE / local 2P: ─────────────────────────────► game sim ◄────┤         │
 │                                         Pixi renderer ◄── state      │         │
 └──────────────────────────────────────────────────────────────────────┼─────────┘
                                                online: seal / cast / hold (JSON)
                                                                       ▼
 ┌──────────────────────────── FastAPI server (/ws) ─────────────────────────────┐
 │ room ─► validate (loadout, chakra, cooldown, silence, seal order ≥100 ms/seal) │
 │      ─► cast_accepted{impacts[]} to both (technique hidden under Mist)          │
 │      ─► opp_seal relay ─► (Phase 3) resolve impacts, HP, statuses               │
 └────────────────────────────────────────────────────────────────────────────────┘
```

### Landmark normalization (per hand, float64)
1. Aspect: pᵢ = (xᵢ·W/H, yᵢ, zᵢ·W/H). MediaPipe x and z are in width units, y in height units.
2. Translation: qᵢ = pᵢ − p₀ (wrist).
3. Scale: s = ¼ Σ_{k∈{5,9,13,17}} ‖pₖ − p₀‖ (mean wrist-to-MCP distance); rᵢ = qᵢ / s.
4. Roll: φ = atan2(r₉ₓ, −r₉ᵧ); rotate every rᵢ by −φ around z so wrist → middle MCP points up. sin φ and cos φ are kept as features, because Dragon differs from other seals only by orientation.
5. Angles: θ = atan2(‖u × v‖, u · v) / π between consecutive bones. That gives 15 flexion angles (3 joints × 5 fingers) plus 4 spread angles between neighbouring base→tip vectors.
6. Slot: [present, 63 coords, 19 angles, sin φ, cos φ] = 85. Hands are slotted by screen x, and a lone hand goes in slot 0. MediaPipe's handedness flips when wrists cross, so it isn't used; the trainer exports mirrored copies instead.
7. Inter-hand (5): wrist Δ/s̄ (3), index-tip distance/s̄, palm-normal dot. Total **175**.

### WebSocket protocol
Defined in `client/src/net/protocol.ts` and `server/protocol.py` (Pydantic discriminated union, unknown fields rejected).

- Client → server: `create_room`, `join_room{code}`, `select_loadout{natures[2]}`, `ready`, `seal{seal, client_ts}`, `cast{technique, seq, client_ts}`, `hold{kind, active}`, `ping{t0}`.
- Server → client: `room_created`, `room_joined`, `match_start{state}`, `state`, `opp_seal{seal|null}`, `cast_accepted{by, technique|null, seq, server_ts, impacts[]}`, `cast_rejected{seq, reason}`, `impact`, `projectile_destroyed`, `status{target, effect, until}`, `match_end`, `pong`, `opponent_left`, `error`.

---

## 3. UI/UX & graphics: Ink & Talisman

Palette: sumi indigo `#1B2233` (paper), washi `#E9E2D0` (text), hanko vermilion `#D4372C` (P1, stamps), rokushō `#3E8C84` (P2), kinpaku gold `#C8A04A` (ultimates), nezumi `#6E7A8A` (secondary). Natures: fire `#E0592A` 火, wind `#9DBF8E` 風, lightning `#E8D06A` 雷, earth `#A77B4F` 土, water `#4F86B8` 水. Every colour is paired with a kanji glyph.

Type: Noto Serif JP (Source Han Serif) for display and kanji, Inter for UI text, Noto Sans JP as the fallback. All three are self-hosted and split by unicode-range, so only the slices a page uses get downloaded.

The signature element is the seal strip. A gold brush ring fills over the 4 lock frames, then a vermilion stamp slams in. Ghost stamps show the legal next seals.

Screens: Title → Calibrate (light, distance, framing) → Loadout → Battle → Results, with Dojo, Lobby and Trainer off the title. Every screen works hands-free with an index-finger cursor and a 0.6 s fist dwell to select.

Accessibility: `prefers-reduced-motion` plus an in-game toggle, ≤ 3 flashes per second, a glyph for every colour cue, visible focus rings, and adjustable lock frames offline.

### Making the graphics better (Phase 2 priorities)
1. **One post-FX stack on the arena root:** AdvancedBloom only on the glow layer, ShockwaveFilter as an ink ripple on impact, 120 ms RGBSplit on heavy hits, Godrays for ultimates.
2. **Brush particles:** a splat atlas in `ParticleContainer` with pooled `Particle`s, additive blending for energy and multiply for ink, and `MeshRope` ink trails behind projectiles.
3. **Paper:** a multiply grain `TilingSprite`, plus a `DisplacementFilter` with a fibre map so ink bleeds.
4. **Juice:** 60–90 ms hit-stop, trauma² screen shake, zoom punch on hits, ink-black bleed on KO.
5. **Your hands as the caster:** the webcam as a dimmed, ink-washed backdrop with a brush skeleton over the hands.
6. **Auto quality tiers** from frame time (High 8k particles with full-res bloom / Med 3k half-res / Low 1k without bloom), plus dynamic `renderer.resolution`.

### 3.1 Skill animation & VFX v2 (Phase 2.6)
Today every projectile is the same orb with an ink rope, and fighters are a static silhouette (`ArenaRenderer.drawShots`, `drawFighters`). The pieces below make each technique readable at a glance and give hits weight. They build on the existing stack: bloom, shockwave, RGB split, sparks, ropes, hit-stop and trauma shake.

**Every technique plays 5 beats**
1. **Anticipation:**
   - A seal circle stamps under the caster's feet in the nature colour.
   - The technique's kanji brush-reveals.
   - The caster's hands glow.
2. **Release:** muzzle flash, a recoil pose, a short camera push toward the target.
3. **Travel:** the archetype's shape, a trail, secondary particles, and a ground shadow so height reads (`high` vs `low`, jump timing).
4. **Impact:**
   - an archetype burst
   - hit-stop scaled by damage (40–140 ms)
   - shake scaled by trauma²
   - an ink decal on the ground
5. **Aftermath:** smoke, embers or droplets linger for 0.5–1 s. Decals fade over 4 s.

**Archetypes:** one draw function each, chosen by a new `vfx` field per technique in `skills.json`.

| Archetype | Techniques | Look |
|---|---|---|
| needle | Needle, Binding Script | thin gold streak, long rope trail, pinprick ring on impact |
| ring | Palm Burst | expanding air rings with a small shockwave distortion |
| flame | Ember Volley, Vermilion Phoenix | flickering fireballs, embers, heat-haze displacement, scorch decal |
| lance | Cinder Lance | long spear core, speed lines, spray out the far side on pierce |
| crescent | Gale Slice, Thousand-Blade Squall | spinning crescent blades, wind streaks, X slash on impact |
| bolt | Arc Dart, Chain Current, Heaven's Lattice | jagged branching polyline re-rolled every 2 frames; ≤ 3 flashes/s |
| rock | Stone Fist, Mountain's Verdict | rotating boulder polygon, debris, crack decal, dust |
| spikes | Quake | spikes erupting one after another along the ground |
| water | Tide Shot, Abyssal Torrent | wobbling blob, ripples, splash, puddle decal |

**Ultimates**
- A 400 ms cut-in: letterbox bars, zoom to the caster, a giant kanji brush stroke across the screen, 0.5× slow-mo for 200 ms, godrays.
- A ground range marker during the telegraph, so the target can read where to be.
- Signature shapes: Phoenix is a bird-shaped emitter; Verdict is a mountain dropping from the top.

**Self effects become objects in the world**
- Bedrock Wall: an earth pillar rising with dust.
- Cyclone Wall: a particle vortex.
- Ash Veil: a flame curtain.
- Mirror Veil: an afterimage clone.
- Mist: drifting fog sprites.
- Healing Spring: rising water motes.
- Tailwind: speed lines on the fighter.

**Character puppet** (replaces the silhouette)
- Brush-stroke limbs with 2-bone IK, and pose blending between states:
  - idle, walk, back-walk
  - dash (afterimages)
  - jump/land (squash and stretch)
  - cast (the locked seal shown in the puppet's hands, then a release thrust)
  - hit (knockback slide with a dust trail)
  - guard, charge, KO

**Camera:** frames both fighters with a clamped zoom, now that the gap changes.

**Audio:** a whoosh, travel and impact layer per archetype in `game/audio`.

**Budget:** pooled sprites only. Archetypes respect the quality tiers (Low drops heat-haze, decals and godrays). Reduced-motion removes shake, slow-mo, zoom punches and flashes.

### Performance rules
- Game state lives outside React, and the HUD is drawn in Pixi. React only renders menus.
- Routes lazy-load, and the camera and model start in parallel.
- Hot paths write into preallocated typed arrays.
- The sim runs on a fixed 60 Hz step.
- Per-frame budget: CV ≤ 6 ms, sim ≤ 1 ms, render ≤ 6 ms. If CV is over budget, it moves to a Web Worker.

---

## 4. Phases

| Phase | Deliverables | Tech | Done when (binary) |
|---|---|---|---|
| 1. CV + trainer | tracker, normalizer, classifier, weave FSM, /trainer, train.py, protocol, validating server | MediaPipe VIDEO mode, sklearn MLP → JSON, FastAPI | ✅ automated: client 41 tests (invariance < 1e-5, FSM cases, prefix-free, TS ↔ sklearn parity < 1e-5), server 12, ML 3. ⏳ user-run: each seal ≥ 90% tracked frames and ≥ 93% leave-one-person-out recall; 60 s idle → 0 locks; CV p95 ≤ 6 ms |
| 2. Combat, VFX, UI, PvE | sim + `combat-vectors.json`, Pixi renderer + ink VFX, HUD, all screens, gesture cursor, boss | Pixi 8, pixi-filters 6, WebAudio | vectors pass; p95 ≥ 58 FPS on High with CV; full flow playable hands-free; boss beatable at each difficulty |
| 2.5 Movement (✅ 2026-12-08; online positions dead-reckoned between 100 ms ticks) | sim x/y + move/dash/jump, `range`/`low`, knockback; `motionReader` + motion gate; Calibrate rest point; Styles; boss movement; Python port + vectors; WS `move`/`dash`/`jump` | same | vectors pass in TS and pytest; a full match is playable with hand position alone (no keyboard); 60 s of walking with no seal held → 0 locks |
| 2.6 VFX v2 (built 2026-12-08: `render/vfx.ts`, `render/puppet.ts`; FPS budget not yet measured on hardware) | 5-beat techniques, 9 archetypes (`vfx` in skills.json), ultimate cut-ins, world-object self effects, puppet fighters, decals, follow camera, per-archetype audio | Pixi 8, pixi-filters 6 | every technique is distinguishable with the HUD hidden; p95 ≥ 58 FPS on High with CV; reduced-motion removes shake, slow-mo and flashes |
| 3. Local 2P + online | split tracker (two half-frame landmarkers), per-player FSMs, socket + lobby, server `combat.py` | createImageBitmap crops, WS | two tabs finish a match with equal HP; invalid casts rejected; Mist never leaks the technique; vectors pass in pytest |
| 4. Latency, anti-cheat, deploy | clock sync, server-timeline rendering, ≤ 150 ms parry rewind, rate limits, reconnect, quality tiers, Docker, CI | NTP-style offset, Fly/Render + static host | ±1 frame agreement at 150 ms latency; a 50 casts/s bot gains nothing; HTTPS + WSS match works |

Known limit: the server can't prove a gesture was real. The seal-timing check and the chakra, cooldown and rate limits cap a cheater at perfect-human speed.
