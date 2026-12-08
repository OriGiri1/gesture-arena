/**
 * Ink & Talisman arena renderer (PixiJS v8). Reads the sim; never writes to it.
 *
 * Layers: world (shaken; shockwave / RGB split filters) → background, webcam, hand skeleton, then the
 * camera (follows both fighters, zooms in as they close) → ground, decals, fighters (brush puppets),
 * glow layer (bloom: shots, VFX, additive particles); hud (not shaken): brush HP bars, chakra, seal
 * strips with ghost stamps, technique banners, damage numbers, ultimate cut-ins.
 * Technique looks live in vfx.ts (one archetype per technique), the fighter rig in puppet.ts.
 * Performance: one pooled ParticleContainer, generated textures, filters on whole layers only,
 * and an automatic quality drop (bloom off, fewer particles) if frames run long.
 */
import {
  Application, ColorMatrixFilter, Container, Graphics, MeshRope, Particle, ParticleContainer, Point, Sprite, Text,
  Texture, TilingSprite, type Filter,
} from 'pixi.js'
import { AdvancedBloomFilter } from 'pixi-filters/advanced-bloom'
import { ShockwaveFilter } from 'pixi-filters/shockwave'
import { RGBSplitFilter } from 'pixi-filters/rgb-split'
import { ARENA_W, facing, has, heightOf, LANE, other, shotX, type Battle, type SimEvent, type Slot, type Status } from '../sim/combat'
import { sealById, skills, type Archetype, type SealId, type Technique } from '../../shared/skills'
import { Puppet } from './puppet'
import { Vfx } from './vfx'

const C = {
  sumi: 0x1b2233, sumiDeep: 0x131927, washi: 0xe9e2d0, hanko: 0xd4372c, rokusho: 0x3e8c84,
  kinpaku: 0xc8a04a, nezumi: 0x6e7a8a,
}
const NATURE_COLOR = new Map(skills.natures.map((n) => [n.id as string, parseInt(n.color.slice(1), 16)]))
const PLAYER_COLOR: Record<Slot, number> = { p1: C.hanko, p2: C.rokusho }
const STATUS_GLYPH: Partial<Record<Status, string>> = {
  silence: '封', stun: '痺', static: '雷', tailwind: '風', mist: '霧', heal: '癒', exposed: '隙', invulnerable: '空', flinch: '怯',
  anchor: '錨', armor: '鎧', substitute: '替',
}
const DISPLAY = '"Noto Serif JP Variable", "Noto Serif JP", serif'
const UI = '"Inter Variable", "Inter", "Noto Sans JP Variable", sans-serif'

const techColor = (t: Technique) => NATURE_COLOR.get(t.set) ?? (t.ultimate ? C.kinpaku : C.washi)
const archOf = (t: Technique): Archetype => t.vfx ?? (t.delivery === 'ground' ? 'spikes' : 'needle')
const NATURE_KANJI = new Map(skills.natures.map((n) => [n.id as string, n.kanji]))
const EARTH = 0xb08a4a

function canvasTexture(size: number, draw: (g: CanvasRenderingContext2D, s: number) => void): Texture {
  const cv = document.createElement('canvas')
  cv.width = cv.height = size
  draw(cv.getContext('2d')!, size)
  return Texture.from(cv)
}

interface Spark {
  p: Particle
  vx: number
  vy: number
  life: number
  max: number
  s0: number
  s1: number
  drag: number
  a0: number
}

interface Floater {
  view: Container
  vy: number
  life: number
  max: number
}

export interface RendererOptions {
  video?: HTMLVideoElement | null
  reducedMotion: boolean
  names: Record<Slot, string>
  /** Local 2P: paint the centre line that splits the camera between the two players. */
  split?: boolean
}

export class ArenaRenderer {
  readonly app: Application
  /** performance.now() until which the game loop should pause the sim (hit-stop). */
  hitStopUntil = 0
  /** performance.now() until which the game loop runs at half speed (ultimate cut-in). */
  slowUntil = 0

  private readonly opts: RendererOptions
  private readonly world = new Container()
  private readonly hud = new Container()
  private readonly bg = new Graphics()
  private readonly ground = new Graphics()
  private readonly fighters: Record<Slot, Container> = { p1: new Container(), p2: new Container() }
  private readonly fighterArt: Record<Slot, Graphics> = { p1: new Graphics(), p2: new Graphics() }
  private readonly puppets: Record<Slot, Puppet> = { p1: new Puppet(), p2: new Puppet() }
  /** Follow camera: everything in the arena that should zoom (not the webcam backdrop or HUD). */
  private readonly cam = new Container()
  private readonly decalLayer = new Graphics()
  private readonly fxLayer = new Graphics()
  private readonly letterbox = new Graphics()
  private readonly vfx: Vfx
  private readonly auras = new Graphics()
  private readonly glow = new Container()
  private readonly shotLayer = new Graphics()
  private readonly beams = new Graphics()
  private readonly hands = new Graphics()
  private readonly hudBars = new Graphics()
  private readonly stripLayer = new Container()
  private readonly statusLayer = new Container()
  private readonly sparks: Spark[] = []
  private readonly floaters: Floater[] = []
  private readonly bloom: AdvancedBloomFilter
  private readonly shock: ShockwaveFilter
  private readonly split: RGBSplitFilter
  private readonly desat = new ColorMatrixFilter()
  private readonly dot: Texture
  private readonly streak: Texture
  private readonly inkStroke: Texture
  private readonly ropes = new Map<number, { rope: MeshRope; pts: Point[] }>()
  private readonly ropeLayer = new Container()
  private particles!: ParticleContainer<Particle>
  private video: Sprite | null = null
  private grain: TilingSprite | null = null
  private names: Record<Slot, Text>
  private banner: Text
  private cutKanji: Text
  private cutIn: { age: number; color: number; slot: Slot } | null = null
  private camZoom = 1
  private camX = 0
  /** Short zoom kick on every release. */
  private punch = 0
  private focus: { slot: Slot; until: number } | null = null
  /** time (renderer seconds) until which each fighter holds the seal pose. */
  private sealUntil: Record<Slot, number> = { p1: 0, p2: 0 }
  private wallRise: Record<Slot, number> = { p1: 0, p2: 0 }

  private trauma = 0
  private shockActive = false
  private splitLife = 0
  private recoil: Record<Slot, number> = { p1: 0, p2: 0 }
  /** On-screen world x per fighter, easing toward the sim's x: knockback reads as a slide, and online ticks look smooth. */
  private shownX: Record<Slot, number> = { p1: (ARENA_W - LANE) / 2, p2: (ARENA_W + LANE) / 2 }
  private lift: Record<Slot, number> = { p1: 0, p2: 0 }
  private flash: Record<Slot, number> = { p1: 0, p2: 0 }
  private castPose: Record<Slot, number> = { p1: 0, p2: 0 }
  private hpShown: Record<Slot, number> = { p1: 100, p2: 100 }
  private hpLag: Record<Slot, number> = { p1: 100, p2: 100 }
  private stripKey = ''
  private sparkCursor = 0
  private frameEma = 16.7
  private slowFrames = 0
  private lowQuality = false
  private time = 0
  private koAt = 0

  // Inputs from the game loop for the HUD.
  private playerSeals: SealId[] = []
  private playerNext: SealId[] = []
  private lockProgress = 0
  private lockPending: SealId | null = null
  /** Right-hand stamp strip; null = a seal hidden by Mist Shroud. */
  private oppSeals: (SealId | null)[] = []

  private constructor(app: Application, opts: RendererOptions) {
    this.app = app
    this.opts = opts
    this.dot = canvasTexture(64, (g, s) => {
      const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2)
      r.addColorStop(0, 'rgba(255,255,255,1)')
      r.addColorStop(0.35, 'rgba(255,255,255,0.55)')
      r.addColorStop(1, 'rgba(255,255,255,0)')
      g.fillStyle = r
      g.fillRect(0, 0, s, s)
    })
    this.streak = canvasTexture(64, (g, s) => {
      g.translate(s / 2, s / 2)
      g.scale(1, 0.28)
      const r = g.createRadialGradient(0, 0, 0, 0, 0, s / 2)
      r.addColorStop(0, 'rgba(255,255,255,0.9)')
      r.addColorStop(1, 'rgba(255,255,255,0)')
      g.fillStyle = r
      g.beginPath()
      g.arc(0, 0, s / 2, 0, Math.PI * 2)
      g.fill()
    })
    this.inkStroke = canvasTexture(64, (g, s) => {
      const along = g.createLinearGradient(0, 0, s, 0)
      along.addColorStop(0, 'rgba(255,255,255,0)')
      along.addColorStop(0.7, 'rgba(255,255,255,0.55)')
      along.addColorStop(1, 'rgba(255,255,255,0.95)')
      g.fillStyle = along
      g.fillRect(0, s * 0.2, s, s * 0.6)
      // Bristle gaps: a few darker streaks so the trail reads as a brush stroke, not a tube.
      g.globalCompositeOperation = 'destination-out'
      for (const y of [0.3, 0.45, 0.62, 0.74]) g.fillRect(0, s * y, s, 2)
    })
    this.bloom = new AdvancedBloomFilter({ threshold: 0.5, bloomScale: 1.1, brightness: 1.05, blur: 6, quality: 5 })
    this.shock = new ShockwaveFilter({ amplitude: 18, wavelength: 140, speed: 700, brightness: 1.08, radius: 520 })
    this.split = new RGBSplitFilter({ red: { x: -4, y: 0 }, green: { x: 0, y: 0 }, blue: { x: 4, y: 0 } })
    this.desat.desaturate()
    this.names = {
      p1: new Text({ text: opts.names.p1, style: { fontFamily: UI, fontSize: 15, fontWeight: '600', fill: C.washi } }),
      p2: new Text({ text: opts.names.p2, style: { fontFamily: UI, fontSize: 15, fontWeight: '600', fill: C.washi } }),
    }
    this.vfx = new Vfx((...a) => this.emit(...a), opts.reducedMotion)
    this.cutKanji = new Text({
      text: '',
      style: { fontFamily: DISPLAY, fontSize: 260, fontWeight: '800', fill: C.washi,
        dropShadow: { color: C.sumiDeep, blur: 24, distance: 0, alpha: 0.9, angle: 0 } },
    })
    this.banner = new Text({
      text: '',
      style: { fontFamily: DISPLAY, fontSize: 54, fontWeight: '800', fill: C.washi, letterSpacing: 2,
        dropShadow: { color: C.sumiDeep, blur: 12, distance: 0, alpha: 0.9, angle: 0 } },
    })
  }

  static async create(host: HTMLElement, opts: RendererOptions): Promise<ArenaRenderer> {
    // Pixi measures text with whatever font is loaded at creation time; load the kanji/UI faces first.
    await Promise.all([
      document.fonts.load(`800 54px ${DISPLAY}`, '子丑寅卯辰巳午未申酉戌亥火風雷土水封痺霧癒隙空勝敗'),
      document.fonts.load(`600 15px ${UI}`, 'You Ink Oni'),
    ]).catch(() => undefined)
    const app = new Application()
    await app.init({ resizeTo: host, background: C.sumi, antialias: true, autoDensity: true, resolution: Math.min(2, devicePixelRatio) })
    host.appendChild(app.canvas)
    const r = new ArenaRenderer(app, opts)
    r.build()
    return r
  }

  private build() {
    const { app, world, hud } = this
    app.stage.addChild(world, hud)

    world.addChild(this.bg)
    if (this.opts.video) {
      const v = new Sprite(Texture.from(this.opts.video))
      v.alpha = 0.2
      v.filters = [this.desat]
      this.video = v
      world.addChild(v)
    }
    this.grain = new TilingSprite({
      texture: canvasTexture(256, (g, s) => {
        const img = g.createImageData(s, s)
        for (let i = 0; i < img.data.length; i += 4) {
          const v = Math.random() < 0.5 ? 233 : 0
          img.data[i] = v; img.data[i + 1] = v * 0.97; img.data[i + 2] = v * 0.9
          img.data[i + 3] = Math.random() * 22
        }
        g.putImageData(img, 0, 0)
      }),
      width: app.screen.width, height: app.screen.height,
    })
    world.addChild(this.grain, this.hands, this.cam)
    this.cam.addChild(this.ground, this.decalLayer, this.auras)
    for (const s of ['p1', 'p2'] as const) {
      this.fighters[s].addChild(this.fighterArt[s])
      this.cam.addChild(this.fighters[s])
    }

    this.particles = new ParticleContainer<Particle>({
      texture: this.dot,
      dynamicProperties: { position: true, vertex: true, rotation: true, color: true },
    })
    this.particles.blendMode = 'add'
    const pool = 2400
    for (let i = 0; i < pool; i++) {
      const p = new Particle({ texture: this.dot, anchorX: 0.5, anchorY: 0.5, alpha: 0 })
      this.particles.addParticle(p)
      this.sparks.push({ p, vx: 0, vy: 0, life: 0, max: 1, s0: 1, s1: 0, drag: 0, a0: 1 })
    }
    this.glow.addChild(this.beams, this.fxLayer, this.ropeLayer, this.shotLayer, this.particles)
    this.glow.filters = [this.bloom]
    // Fixed filter area: auto bounds change every frame and clip glow at their edge.
    this.glow.filterArea = this.app.screen
    this.cam.addChild(this.glow)

    this.banner.anchor.set(0.5)
    this.banner.alpha = 0
    this.cutKanji.anchor.set(0.5)
    this.cutKanji.alpha = 0
    hud.addChild(this.letterbox, this.cutKanji, this.hudBars, this.names.p1, this.names.p2, this.statusLayer, this.stripLayer, this.banner)
    this.buildStatusGlyphs()
    this.drawStatic()
    app.renderer.on('resize', () => this.drawStatic())
  }

  // ---------- geometry ----------
  private get W() { return this.app.screen.width }
  private get H() { return this.app.screen.height }
  private get groundY() { return this.H * 0.7 }
  /** World x (0 … ARENA_W) → screen x. The spawn points land at 17% and 83% of the width. */
  private laneX(x: number) {
    const l = this.W * 0.06, r = this.W * 0.94
    return l + (x / ARENA_W) * (r - l)
  }
  private fighterX(s: Slot) { return this.laneX(this.shownX[s]) }
  private chestY() { return this.groundY - 118 }
  /** Arena (camera) coordinates → screen coordinates, for HUD text placed over the arena. */
  private toScreen(x: number, y: number): { x: number; y: number } {
    return this.cam.toGlobal(new Point(x, y))
  }
  /** Front hand of a fighter in arena coordinates. */
  private handAt(s: Slot): [number, number] {
    const [hx, hy] = this.puppets[s].handPos(s === 'p1' ? 1 : -1)
    return [this.fighterX(s) + hx, this.groundY - this.lift[s] + hy]
  }

  private drawStatic() {
    const { W, H } = this
    this.bg.clear().rect(0, 0, W, H).fill(C.sumi)
    // A low moon of wash behind the arena gives depth without an image request.
    this.bg.circle(W * 0.5, H * 0.42, Math.min(W, H) * 0.42).fill({ color: 0x2a3550, alpha: 0.55 })
    this.bg.circle(W * 0.5, H * 0.42, Math.min(W, H) * 0.3).fill({ color: 0x34405e, alpha: 0.35 })
    if (this.grain) {
      this.grain.width = W
      this.grain.height = H
    }
    if (this.video && this.opts.video) {
      // Cover-fit and mirror, like looking into a mirror.
      const vw = this.opts.video.videoWidth || 640, vh = this.opts.video.videoHeight || 480
      const k = Math.max(W / vw, H / vh)
      this.video.scale.set(-k, k)
      this.video.position.set(W - (W - vw * k) / 2, (H - vh * k) / 2)
    }
    // Ground: a few offset brush strokes read as one inked line.
    const g = this.ground.clear()
    const y = this.groundY
    for (let i = 0; i < 4; i++) {
      g.moveTo(W * 0.04, y + i * 1.5 - 2)
      for (let x = 0.04; x <= 0.96; x += 0.04) g.lineTo(W * x, y + Math.sin(x * 37 + i) * 1.6 + i * 1.5 - 2)
      g.stroke({ width: 2.5 - i * 0.4, color: C.washi, alpha: 0.32 - i * 0.06, cap: 'round' })
    }
    if (this.opts.split) {
      // Hands in this band count for neither player (cv/splitHands DEAD_ZONE, 8% of the frame).
      for (let yy = H * 0.12; yy < H * 0.9; yy += 22) g.moveTo(W / 2, yy).lineTo(W / 2, yy + 12)
      g.stroke({ width: 3, color: C.washi, alpha: 0.35, cap: 'round' })
      g.rect(W * 0.46, H * 0.12, W * 0.08, H * 0.78).fill({ color: C.sumi, alpha: 0.25 })
    }
    this.names.p1.position.set(40, 22)
    this.names.p2.anchor.set(1, 0)
    this.names.p2.position.set(W - 40, 22)
    this.stripKey = ''
  }

  // ---------- inputs from the game loop ----------
  setPlayerStrip(seals: readonly SealId[], next: readonly SealId[], progress: number, pending: SealId | null) {
    this.playerSeals = [...seals]
    this.playerNext = [...next]
    this.lockProgress = progress
    this.lockPending = pending
  }

  setOpponentStrip(seals: readonly (SealId | null)[]) {
    this.oppSeals = [...seals]
  }

  /** Brush skeleton over the webcam backdrop; `hands` are MediaPipe normalized landmarks. */
  setHands(hands: readonly (readonly { x: number; y: number }[])[], vw: number, vh: number) {
    const g = this.hands.clear()
    if (!this.video || hands.length === 0) return
    const k = Math.max(this.W / vw, this.H / vh)
    const ox = (this.W - vw * k) / 2, oy = (this.H - vh * k) / 2
    const map = (p: { x: number; y: number }) => [this.W - (ox + p.x * vw * k), oy + p.y * vh * k] as const
    const bones = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [5, 9, 10, 11, 12], [9, 13, 14, 15, 16], [13, 17, 18, 19, 20], [0, 17]]
    for (const h of hands) {
      for (const chain of bones) {
        const [x0, y0] = map(h[chain[0]])
        g.moveTo(x0, y0)
        for (let i = 1; i < chain.length; i++) {
          const [x, y] = map(h[chain[i]])
          g.lineTo(x, y)
        }
      }
      g.stroke({ width: 5, color: C.washi, alpha: 0.28, cap: 'round', join: 'round' })
    }
    // Lock ring: fills over the debounce frames around the first hand.
    if (this.lockProgress > 0 && hands[0]) {
      const [cx, cy] = map(hands[0][9])
      g.arc(cx, cy, 64, -Math.PI / 2, -Math.PI / 2 + this.lockProgress * Math.PI * 2)
      g.stroke({ width: 7, color: C.kinpaku, alpha: 0.9, cap: 'round' })
    }
  }

  // ---------- events ----------
  onEvent(e: SimEvent, b: Battle) {
    const now = performance.now()
    const motion = !this.opts.reducedMotion
    switch (e.type) {
      case 'cast': {
        // Beat 1, anticipation: a seal circle under the feet and the hands held in the seal until release.
        const hidden = e.slot === 'p2' && has(b.fighters.p2, 'mist', e.t)
        const color = hidden ? C.washi : techColor(e.tech)
        const windup = (e.tech.telegraphMs ?? 0) / 1000
        this.sealUntil[e.slot] = this.time + windup + 0.12
        this.vfx.add('sigil', this.fighterX(e.slot), this.groundY, color, Math.max(0.6, windup + 0.4))
        if (e.tech.seals.length > 1) this.showBanner(hidden ? '？' : e.tech.name, e.tech.ultimate ? C.kinpaku : color)
        if (e.tech.ultimate) this.startCutIn(e.slot, e.tech, hidden)
        if (e.tech.delivery === 'self') this.selfCast(e.slot, e.tech, b)
        const [hx, hy] = this.handAt(e.slot)
        this.burst(hx, hy, color, e.tech.ultimate ? 50 : 12, 180, 0.45)
        break
      }
      case 'launch': {
        // Beat 2, release: thrust, muzzle flash, a little zoom kick.
        const t = e.shot.tech
        const owner = e.shot.owner
        if (e.shot.hit > 0 && t.delivery !== 'beam') {
          this.castPose[owner] = 0.2 // volleys: each extra shot is another thrust, no extra flash
          break
        }
        this.castPose[owner] = 0.3
        this.sealUntil[owner] = 0
        const [hx, hy] = this.handAt(owner)
        this.vfx.muzzle(archOf(t), hx, hy, facing(owner), techColor(t), !!t.ultimate)
        if (motion) this.punch = Math.min(0.06, this.punch + (t.ultimate ? 0.05 : 0.02))
        if (t.delivery === 'beam') {
          // A beam stops at its range: drawn to the target, or short of one standing too far away.
          const gap = Math.abs(b.fighters[other(owner)].x - e.shot.x0)
          const end = e.shot.x0 + facing(owner) * Math.min(gap, t.range ?? Infinity)
          this.vfx.beam(archOf(t), hx, this.laneX(end), this.chestY() - 20, techColor(t), !!t.ultimate)
          if (motion) this.trauma = Math.min(1, this.trauma + (t.ultimate ? 0.6 : 0.3))
        }
        break
      }
      case 'collide': {
        const x = this.laneX(e.x)
        this.burst(x, this.chestY(), C.washi, 46, 420, 0.55)
        this.vfx.add('ring', x, this.chestY() - 20, C.washi, 0.35, { size: 60 })
        if (e.winner) this.vfx.add('flash', x, this.chestY() - 20, techColor(e.winner.tech), 0.15, { size: 40 })
        if (motion) this.trauma = Math.min(1, this.trauma + 0.25)
        break
      }
      case 'parry': {
        const x = this.fighterX(e.by)
        this.burst(x + (e.by === 'p1' ? 40 : -40), this.chestY(), C.kinpaku, 60, 500, 0.6)
        this.floatText(x, this.chestY() - 90, 'Parry', C.kinpaku, 30)
        this.hitStopUntil = now + 90
        break
      }
      case 'hit': {
        const x = this.fighterX(e.target)
        const color = techColor(e.shot.tech)
        const heavy = e.damage >= 14 || !!e.shot.tech.ultimate
        const y = e.shot.tech.delivery === 'ground' ? this.groundY - 30 : this.chestY() - 20 - this.lift[e.target]
        if (e.block === 'none' || e.block === 'pierce' || (e.block === 'guard' && e.damage > 0)) {
          // Beat 4, impact: the archetype's burst and decal, hit-stop that grows with the damage.
          this.recoil[e.target] = heavy ? 26 : 12
          this.flash[e.target] = motion ? 0.12 : 0
          this.vfx.impact(archOf(e.shot.tech), x, y, this.groundY, facing(e.shot.owner), color, heavy)
          this.burst(x, y, color, heavy ? 30 : 10, heavy ? 520 : 320, heavy ? 0.55 : 0.4)
          this.floatText(x, this.chestY() - 70, e.damage.toFixed(e.damage % 1 ? 1 : 0), e.block === 'guard' ? C.nezumi : C.washi, heavy ? 40 : 28)
          if (motion) {
            this.trauma = Math.min(1, this.trauma + (heavy ? 0.55 : 0.22))
            if (heavy) this.shockAt(x, this.chestY())
            if (e.shot.tech.ultimate) this.splitLife = 0.18
          }
          if (heavy || e.shot.weight >= 2) this.hitStopUntil = now + Math.min(140, 40 + e.damage * 4)
        } else if (e.block === 'substitute') {
          this.vfx.add('log', x, this.groundY, C.washi, 0.8, { dir: -facing(e.target) })
          for (let i = 0; i < 24; i++) this.emit(x, this.groundY - 60, (Math.random() - 0.5) * 220, (Math.random() - 0.5) * 220, C.nezumi, 0.7, 1.1, 1.8, 2.5, false, 0.5)
          this.floatText(x, this.chestY() - 80, 'Substitution', C.nezumi, 24)
        } else {
          const label = { dodge: 'Dodged', wall: 'Blocked', decoy: 'Decoy', full_block: 'Blocked', guard: 'Blocked', substitute: 'Substitution', pierce: '', none: '' }[e.block]
          this.burst(x + (e.target === 'p1' ? 50 : -50), this.chestY(), C.washi, 24, 300, 0.4)
          if (label) this.floatText(x, this.chestY() - 80, label, C.nezumi, 24)
        }
        break
      }
      case 'expire': {
        // Out of range: the shot frays into ink and is gone.
        const x = this.laneX(shotX(e.shot, e.t))
        this.burst(x, this.chestY() - 20, techColor(e.shot.tech), 14, 160, 0.35)
        this.vfx.decal('ink', x, this.groundY, techColor(e.shot.tech), 0.6)
        break
      }
      case 'move': {
        const x = this.fighterX(e.slot)
        const back = -facing(e.slot)
        if (e.kind === 'dash' || e.kind === 'blink') {
          // Speed streaks trailing the dash, and a puff where it started.
          for (let i = 0; i < 14; i++) this.emit(x, this.groundY - 30 - Math.random() * 90, back * (400 + Math.random() * 300), 0, PLAYER_COLOR[e.slot], 0.3, 0.5, 0, 3, true, 0.7)
          for (let i = 0; i < 8; i++) this.emit(x, this.groundY - 10, (Math.random() - 0.5) * 120, -30 - Math.random() * 40, C.nezumi, 0.4, 0.5, 0.8, 2, false, 0.22)
        } else if (e.kind === 'jump') {
          for (let i = 0; i < 10; i++) this.emit(x + (Math.random() - 0.5) * 50, this.groundY, (Math.random() - 0.5) * 160, -30 - Math.random() * 60, C.washi, 0.45, 0.45, 0, 3)
        } else if (e.kind === 'knockback') {
          // Dust kicked up as the feet slide back.
          for (let i = 0; i < 12; i++) this.emit(x, this.groundY - 4, -back * (60 + Math.random() * 160), -40 - Math.random() * 80, C.nezumi, 0.5, 0.5, 0, 2.5)
        }
        break
      }
      case 'burn':
        this.floatText(this.fighterX(e.slot), this.chestY() - 60, String(e.damage), NATURE_COLOR.get('fire')!, 28)
        this.burst(this.fighterX(e.slot), this.chestY(), NATURE_COLOR.get('fire')!, 40, 300, 0.5)
        break
      case 'interrupt':
        this.floatText(this.fighterX(e.slot), this.chestY() - 100, 'Interrupted', C.hanko, 26)
        break
      case 'ko':
        this.koAt = now
        this.world.filters = [this.desat]
        if (motion) this.trauma = 1
        break
      default:
        break
    }
  }

  /** Ultimate cut-in: letterbox, a giant nature kanji brushed across, godrays, zoom to the caster, slow-mo. */
  private startCutIn(slot: Slot, tech: Technique, hidden: boolean) {
    const color = hidden ? C.washi : techColor(tech)
    this.cutIn = { age: 0, color, slot }
    this.cutKanji.text = hidden ? '？' : (NATURE_KANJI.get(tech.set) ?? '奥')
    this.cutKanji.style.fill = color
    this.vfx.add('rays', this.fighterX(slot), this.groundY, color, 1.1)
    if (!this.opts.reducedMotion) {
      this.trauma = Math.min(1, this.trauma + 0.35)
      this.slowUntil = performance.now() + 200
      this.focus = { slot, until: performance.now() + 400 }
    }
  }

  /** Self techniques: a one-off flourish on cast; the lasting object is drawn from the status in drawFighters. */
  private selfCast(slot: Slot, tech: Technique, b: Battle) {
    const x = this.fighterX(slot), dir = facing(slot)
    const color = techColor(tech)
    switch (tech.effect?.type) {
      case 'wall_absorb':
        this.wallRise[slot] = 0
        for (let i = 0; i < 26; i++) this.emit(this.laneX(b.fighters[slot].wallX), this.groundY, (Math.random() - 0.5) * 260, -60 - Math.random() * 200, EARTH, 0.7, 0.5, 0.2, 1, false, 0.45)
        break
      case 'heal':
        this.vfx.add('ripple', x, this.groundY, color, 0.9, { size: 1 })
        break
      case 'anchor':
        this.vfx.add('ring', x, this.groundY - 4, EARTH, 0.5, { size: 70 })
        this.vfx.decal('crack', x, this.groundY, EARTH, 0.8)
        break
      case 'tailwind':
      case 'wall_destroy':
        for (let i = 0; i < 20; i++) this.emit(x, this.groundY - Math.random() * 140, dir * (200 + Math.random() * 300), (Math.random() - 0.5) * 60, color, 0.4, 0.5, 0, 1.5, true, 0.6)
        break
      default:
        this.vfx.add('ring', x, this.chestY(), color, 0.35, { size: 50 })
    }
  }

  /** Short feedback above a fighter, e.g. why a cast was refused. */
  notice(slot: Slot, text: string) {
    this.floatText(this.fighterX(slot), this.chestY() - 130 - this.lift[slot], text, C.nezumi, 22)
  }

  private showBanner(text: string, color: number) {
    this.banner.text = text
    this.banner.style.fill = color
    this.banner.position.set(this.W / 2, this.H * 0.2)
    this.banner.alpha = 1
    this.banner.scale.set(1.25)
  }

  /** Text over the arena; x, y are arena (camera) coordinates. */
  private floatText(x: number, y: number, text: string, color: number, size: number) {
    const t = new Text({ text, style: { fontFamily: DISPLAY, fontSize: size, fontWeight: '800', fill: color,
      dropShadow: { color: C.sumiDeep, blur: 6, distance: 0, alpha: 0.9, angle: 0 } } })
    t.anchor.set(0.5)
    const p = this.toScreen(x, y)
    t.position.set(p.x, p.y)
    this.hud.addChild(t)
    this.floaters.push({ view: t, vy: -60, life: 0, max: 0.9 })
  }

  private shockAt(x: number, y: number) {
    this.shock.center = this.toScreen(x, y)
    this.shock.time = 0
    this.shockActive = true
  }

  private emit(x: number, y: number, vx: number, vy: number, color: number, life: number, s0: number, s1: number, drag = 2, streak = false, a0 = 1) {
    if (this.lowQuality && (this.sparkCursor & 1)) {
      this.sparkCursor++
      return
    }
    const sp = this.sparks[this.sparkCursor++ % this.sparks.length]
    sp.p.x = x
    sp.p.y = y
    sp.p.tint = color
    sp.p.alpha = a0
    sp.a0 = a0
    sp.p.texture = streak ? this.streak : this.dot
    sp.p.rotation = Math.atan2(vy, vx)
    sp.vx = vx
    sp.vy = vy
    sp.life = 0
    sp.max = life
    sp.s0 = s0
    sp.s1 = s1
    sp.drag = drag
  }

  private burst(x: number, y: number, color: number, n: number, speed: number, size: number) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2
      const v = speed * (0.3 + Math.random() * 0.7)
      this.emit(x, y, Math.cos(a) * v, Math.sin(a) * v - 60, i % 3 === 0 ? C.washi : color, 0.35 + Math.random() * 0.45, size * (0.6 + Math.random()), 0, 3.2, true)
    }
  }

  // ---------- per frame ----------
  render(b: Battle, dtMs: number) {
    const dt = Math.min(0.05, dtMs / 1000)
    this.time += dt
    this.trackQuality(dtMs)

    this.updateCamera(b, dt)
    this.drawFighters(b, dt)
    this.drawShots(b, dt)
    this.vfx.update(this.fxLayer, this.decalLayer, dt, this.groundY)
    this.updateSparks(dt)
    this.drawCutIn(dt)
    this.drawHud(b, dt)
    this.drawStrips(b)
    this.updateFloaters(dt)

    // Camera juice.
    const shake = this.opts.reducedMotion ? 0 : 22 * this.trauma * this.trauma
    this.world.position.set((Math.random() * 2 - 1) * shake, (Math.random() * 2 - 1) * shake)
    this.trauma = Math.max(0, this.trauma - dt * 1.7)

    const filters: Filter[] = []
    if (this.koAt) filters.push(this.desat)
    if (this.shockActive) {
      this.shock.time += dt
      if (this.shock.time > 1) this.shockActive = false
      else filters.push(this.shock)
    }
    if (this.splitLife > 0) {
      this.splitLife -= dt
      filters.push(this.split)
    }
    this.world.filters = filters

    if (this.banner.alpha > 0) {
      this.banner.alpha = Math.max(0, this.banner.alpha - dt * 0.9)
      this.banner.scale.set(1 + (this.banner.scale.x - 1) * 0.82)
    }
  }

  /**
   * Frames both fighters: zooms in (never out past 1×) as they close, pans only while zoomed so the
   * arena's edges never show, and briefly focuses an ultimate's caster.
   */
  private updateCamera(b: Battle, dt: number) {
    const { W } = this
    const a = this.laneX(b.fighters.p1.x), c = this.laneX(b.fighters.p2.x)
    let z = this.opts.reducedMotion ? 1 : Math.min(1.3, Math.max(1, (W * 0.78) / (Math.abs(c - a) + 340)))
    let cx = (a + c) / 2
    if (this.focus && performance.now() < this.focus.until) {
      z = Math.max(z, 1.22)
      cx = this.fighterX(this.focus.slot)
    } else this.focus = null
    z += this.punch
    this.punch = Math.max(0, this.punch - dt * 0.25)
    const k = Math.min(1, dt * 4)
    this.camZoom += (z - this.camZoom) * k
    const half = W / (2 * this.camZoom)
    this.camX += (Math.min(W - half, Math.max(half, cx)) - this.camX) * k
    if (!this.camX) this.camX = W / 2
    this.cam.scale.set(this.camZoom)
    this.cam.pivot.set(this.camX, this.groundY)
    this.cam.position.set(W / 2, this.groundY)
  }

  private drawCutIn(dt: number) {
    const g = this.letterbox.clear()
    const ci = this.cutIn
    if (!ci) return
    ci.age += dt
    const { W, H } = this
    const k = ci.age / 0.9
    if (k >= 1) {
      this.cutIn = null
      this.cutKanji.alpha = 0
      return
    }
    const inOut = Math.min(1, ci.age / 0.12, (0.9 - ci.age) / 0.2)
    const bar = H * 0.11 * inOut
    g.rect(0, 0, W, bar).fill({ color: 0x07090f, alpha: 0.92 })
    g.rect(0, H - bar, W, bar).fill({ color: 0x07090f, alpha: 0.92 })
    // A brush band swept across, the kanji revealed along it.
    const sweep = Math.min(1, ci.age / 0.25)
    const fromLeft = ci.slot === 'p1'
    const bw = W * sweep
    g.rect(fromLeft ? 0 : W - bw, H * 0.36, bw, H * 0.22).fill({ color: ci.color, alpha: 0.22 * inOut })
    g.rect(fromLeft ? 0 : W - bw, H * 0.36 + H * 0.2, bw, 4).fill({ color: ci.color, alpha: 0.6 * inOut })
    this.cutKanji.position.set(W / 2 + (fromLeft ? -1 : 1) * (1 - sweep) * W * 0.25, H * 0.47)
    this.cutKanji.scale.set(0.6 + 0.4 * sweep, 1)
    this.cutKanji.alpha = inOut
  }

  private trackQuality(dtMs: number) {
    this.frameEma += (dtMs - this.frameEma) * 0.05
    if (!this.lowQuality && this.frameEma > 22) {
      if (++this.slowFrames > 120) {
        // Two seconds under ~45 FPS: drop the most expensive pass.
        this.lowQuality = true
        this.glow.filters = []
      }
    } else {
      this.slowFrames = 0
    }
  }

  private drawFighters(b: Battle, dt: number) {
    const a = this.auras.clear()
    for (const s of ['p1', 'p2'] as const) {
      const f = b.fighters[s]
      const dir = s === 'p1' ? 1 : -1
      const view = this.fighters[s]
      const art = this.fighterArt[s]
      const puppet = this.puppets[s]
      this.recoil[s] *= Math.pow(0.002, dt)
      this.flash[s] = Math.max(0, this.flash[s] - dt)
      this.castPose[s] = Math.max(0, this.castPose[s] - dt)
      this.shownX[s] += (f.x - this.shownX[s]) * Math.min(1, dt * 18)
      this.lift[s] = heightOf(f, b.t)
      const air = this.lift[s] > 0
      const dashing = b.t < f.dashUntil
      puppet.update({
        walk: air ? 0 : f.move,
        air,
        dash: dashing,
        seal: this.time < this.sealUntil[s],
        release: this.castPose[s] / 0.3,
        guard: f.holds.has('guard'),
        charge: f.holds.has('charge'),
        hit: Math.min(1, this.recoil[s] / 20),
      }, dt)
      view.position.set(this.fighterX(s) - dir * this.recoil[s], this.groundY - this.lift[s])
      view.alpha = has(f, 'invulnerable', b.t) ? 0.4 : 1

      const ink = this.flash[s] > 0 ? 0xffffff : C.washi
      const sash = PLAYER_COLOR[s]
      art.clear()
      if (dashing) {
        // Afterimages strung out behind the dash.
        const back = -Math.sign(f.dashDir || dir)
        puppet.draw(art, dir, sash, sash, 0.28, back * 34)
        puppet.draw(art, dir, sash, sash, 0.14, back * 68)
      }
      if (has(f, 'decoy', b.t)) puppet.draw(art, dir, C.washi, sash, 0.28 + Math.sin(this.time * 5) * 0.06, dir * 58)
      puppet.draw(art, dir, ink, sash)
      if (has(f, 'armor', b.t) || has(f, 'anchor', b.t)) {
        art.circle(0, -70, 64).stroke({ width: 3, color: EARTH, alpha: 0.5 + Math.sin(this.time * 12) * 0.2 })
      }
      // Fall backwards, away from the opponent.
      if (this.koAt && b.winner !== s) view.rotation = -dir * Math.min(Math.PI / 2, Math.abs(view.rotation) + dt * 3)
      else view.rotation = 0

      const cx = this.fighterX(s), cy = this.chestY() - this.lift[s]
      // Hands glow while forming a seal.
      if (this.time < this.sealUntil[s]) {
        const [hx, hy] = this.handAt(s)
        a.circle(hx, hy, 14 + Math.sin(this.time * 20) * 3).fill({ color: C.kinpaku, alpha: 0.35 })
        if (Math.random() < 0.5) this.emit(hx, hy, (Math.random() - 0.5) * 40, -40 - Math.random() * 40, C.kinpaku, 0.4, 0.3, 0, 1)
      }
      if (f.holds.has('guard')) {
        a.arc(cx + dir * 46, cy + 10, 86, -Math.PI / 2.4, Math.PI / 2.4, dir < 0)
        a.stroke({ width: 7, color: C.rokusho, alpha: 0.85, cap: 'round' })
      }
      if (f.holds.has('charge') && Math.random() < 0.8) {
        this.emit(cx + (Math.random() - 0.5) * 70, this.groundY - Math.random() * 20, 0, -90 - Math.random() * 120, C.kinpaku, 0.8, 0.35, 0, 0.5)
      }
      if (has(f, 'wall_destroy', b.t)) {
        // Cyclone Wall: a vortex of wind in front.
        for (let i = 0; i < 4; i++) {
          const ang = this.time * 9 + i * 1.57
          a.ellipse(cx + dir * 80, cy - 10 + Math.sin(ang) * 60, 26 + Math.cos(ang) * 10, 8).stroke({ width: 2, color: NATURE_COLOR.get('wind')!, alpha: 0.55 })
        }
        for (let i = 0; i < 2; i++) this.emit(cx + dir * 80, cy + (Math.random() - 0.5) * 160, dir * -40, (Math.random() - 0.5) * 260, NATURE_COLOR.get('wind')!, 0.4, 0.5, 0, 1, true)
      }
      if (has(f, 'wall_absorb', b.t)) {
        // Bedrock Wall: a stone pillar that rises out of the floor, stacked blocks with a crack.
        this.wallRise[s] = Math.min(1, this.wallRise[s] + dt * 5)
        const h = 160 * (1 - (1 - this.wallRise[s]) ** 3)
        const wx = this.laneX(f.wallX)
        a.roundRect(wx - 18, this.groundY - h, 36, h, 4).fill({ color: EARTH, alpha: 0.95 })
        for (let y = this.groundY - 40; y > this.groundY - h; y -= 40) a.moveTo(wx - 18, y).lineTo(wx + 18, y)
        a.stroke({ width: 2, color: 0x5a4422, alpha: 0.8 })
        a.moveTo(wx - 4, this.groundY - h + 10).lineTo(wx + 6, this.groundY - h + 40).lineTo(wx - 2, this.groundY - h + 70).stroke({ width: 2, color: 0x3a2a12, alpha: 0.7 })
        if (this.wallRise[s] < 1) this.emit(wx + (Math.random() - 0.5) * 40, this.groundY, (Math.random() - 0.5) * 120, -60, C.nezumi, 0.4, 0.5, 0.7, 1.5, false, 0.18)
      }
      if (air) {
        // Shadow on the ground shrinks as the fighter rises, so jump height reads at a glance.
        const k = Math.max(0.3, 1 - this.lift[s] / 200)
        a.ellipse(cx, this.groundY + 2, 34 * k, 6 * k).fill({ color: C.sumiDeep, alpha: 0.5 })
      }
      if (has(f, 'full_block', b.t)) {
        // Ash Veil: a curtain of flame tongues in front.
        for (let i = 0; i < 7; i++) {
          const fx = cx + dir * (56 + (i % 2) * 8)
          const fy = this.groundY - i * 24
          const h = 26 + Math.random() * 18
          a.moveTo(fx - 9, fy).lineTo(fx + dir * 4, fy - h).lineTo(fx + 9, fy).closePath().fill({ color: NATURE_COLOR.get('fire')!, alpha: 0.6 })
        }
        if (Math.random() < 0.7) this.emit(cx + dir * 60, cy + (Math.random() - 0.5) * 150, dir * 30, -60, NATURE_COLOR.get('fire')!, 0.5, 0.55, 0, 1)
      }
      if (has(f, 'mist', b.t) && Math.random() < 0.5) {
        this.emit(cx + (Math.random() - 0.5) * 200, this.groundY - Math.random() * 160, (Math.random() - 0.5) * 30, -6, C.washi, 1.6, 1.4, 2.4, 0.2, false, 0.12)
      }
      if (has(f, 'heal', b.t) && Math.random() < 0.6) {
        this.emit(cx + (Math.random() - 0.5) * 60, this.groundY - 4, 0, -60 - Math.random() * 50, NATURE_COLOR.get('water')!, 1, 0.35, 0, 0.3)
      }
      if (has(f, 'tailwind', b.t) && Math.random() < 0.5) {
        this.emit(cx - dir * 40, this.groundY - 20 - Math.random() * 120, -dir * 500, 0, NATURE_COLOR.get('wind')!, 0.25, 0.5, 0, 0, true, 0.5)
      }
      if (has(f, 'static', b.t) && Math.random() < 0.25) {
        this.vfx.add('zap', cx + (Math.random() - 0.5) * 60, cy + (Math.random() - 0.5) * 80, NATURE_COLOR.get('lightning')!, 0.12, { size: 26 })
      }
      if (has(f, 'exposed', b.t)) {
        a.circle(cx, cy + 10, 70 + Math.sin(this.time * 18) * 4).stroke({ width: 3, color: C.hanko, alpha: 0.7 })
      }
    }
  }

  private drawShots(b: Battle, dt: number) {
    const g = this.shotLayer.clear()
    const seen = new Set<number>()
    for (const s of b.shots) {
      const color = techColor(s.tech)
      const size = s.tech.ultimate ? 30 : 9 + s.weight * 5
      const arch = archOf(s.tech)
      const dir = facing(s.owner)
      if (!s.launched) {
        // Wind-up: a gathering orb at the caster's hand; ultimates also mark where they will land.
        const k = Math.min(1, 1 - (s.launchAt - b.t) / Math.max(1, s.tech.telegraphMs ?? 1))
        const [hx, hy] = this.handAt(s.owner)
        g.circle(hx, hy, size * (0.3 + 0.7 * k)).fill({ color, alpha: 0.85 })
        if (s.tech.ultimate && s.hit === 0) {
          const tx = this.fighterX(other(s.owner))
          const pulse = 0.5 + 0.5 * Math.sin(this.time * 14)
          g.ellipse(tx, this.groundY + 2, 70, 12).stroke({ width: 3, color, alpha: 0.5 + 0.4 * pulse })
          for (let x = this.fighterX(s.owner) + dir * 60; (tx - x) * dir > 20; x += dir * 36) g.moveTo(x, this.groundY + 6).lineTo(x + dir * 18, this.groundY + 6)
          g.stroke({ width: 3, color, alpha: 0.45 * k })
        }
        continue
      }
      if (s.speed === Infinity) continue
      const x = this.laneX(shotX(s, b.t))
      let y = s.tech.delivery === 'ground' ? this.groundY - 14 : this.chestY() - 20
      if (s.tech.id === 'mountains_verdict') {
        // Mountain's Verdict falls from the sky onto the target rather than flying flat.
        const tx = this.fighterX(other(s.owner)), x0 = this.laneX(s.x0)
        const p = Math.min(1, Math.abs(x - x0) / Math.max(1, Math.abs(tx - x0)))
        const top = Math.min(440, this.groundY - 40) // start just inside the top of the screen
        y = this.groundY - top + Math.pow(p, 1.4) * (top - 98)
      }
      if (arch === 'needle' || arch === 'lance' || arch === 'flame' || arch === 'water') this.drawRope(s.id, b.t, s, y, size, color, seen)
      this.vfx.travel(g, arch, x, y, dir, size, color, this.time, !!s.tech.ultimate, s.id, this.groundY)
    }
    for (const [id, r] of this.ropes) {
      if (seen.has(id)) continue
      r.rope.destroy()
      this.ropes.delete(id)
    }
    void dt
  }

  /** Ink-stroke trail: points sampled along the shot's own path over the last ~140 ms. */
  private drawRope(id: number, t: number, s: Battle['shots'][number], y: number, size: number, color: number, seen: Set<number>) {
    const N = 12
    seen.add(id)
    let r = this.ropes.get(id)
    if (!r) {
      const pts = Array.from({ length: N }, () => new Point())
      const rope = new MeshRope({ texture: this.inkStroke, points: pts, width: size * 2.4 })
      rope.blendMode = 'add'
      this.ropeLayer.addChild(rope)
      r = { rope, pts }
      this.ropes.set(id, r)
    }
    r.rope.tint = color
    for (let i = 0; i < N; i++) {
      const back = (N - 1 - i) * (140 / (N - 1)) // tail first, head last
      const k = 1 - i / (N - 1)
      // Half-pixel spread keeps segments non-zero right after launch, when the samples coincide.
      const spread = (N - 1 - i) * 0.5 * (s.owner === 'p1' ? -1 : 1)
      r.pts[i].set(this.laneX(shotX(s, Math.max(s.launchAt, t - back))) + spread, y + Math.sin(i * 0.9 + this.time * 14) * size * 0.12 * k)
    }
  }

  private updateSparks(dt: number) {
    for (const sp of this.sparks) {
      if (sp.life >= sp.max) continue
      sp.life += dt
      const k = sp.life / sp.max
      if (k >= 1) {
        sp.p.alpha = 0
        continue
      }
      const damp = Math.exp(-sp.drag * dt)
      sp.vx *= damp
      sp.vy = sp.vy * damp + 140 * dt
      sp.p.x += sp.vx * dt
      sp.p.y += sp.vy * dt
      const s = sp.s0 + (sp.s1 - sp.s0) * k
      sp.p.scaleX = sp.p.texture === this.streak ? s * 1.8 : s
      sp.p.scaleY = s
      sp.p.rotation = Math.atan2(sp.vy, sp.vx)
      sp.p.alpha = sp.a0 * (1 - k * k)
    }
  }

  private updateFloaters(dt: number) {
    for (const f of this.floaters) {
      f.life += dt
      f.view.y += f.vy * dt
      f.view.alpha = 1 - Math.max(0, (f.life / f.max - 0.5) * 2)
    }
    for (const f of this.floaters.filter((x) => x.life >= x.max)) f.view.destroy()
    for (let i = this.floaters.length - 1; i >= 0; i--) if (this.floaters[i].life >= this.floaters[i].max) this.floaters.splice(i, 1)
  }

  private drawHud(b: Battle, dt: number) {
    const g = this.hudBars.clear()
    const { W } = this
    const barW = Math.min(520, W * 0.36)
    for (const s of ['p1', 'p2'] as const) {
      const f = b.fighters[s]
      const hp = Math.max(0, f.hp)
      this.hpShown[s] += (hp - this.hpShown[s]) * Math.min(1, dt * 14)
      this.hpLag[s] = this.hpLag[s] > this.hpShown[s] ? this.hpLag[s] - dt * 22 : this.hpShown[s]
      const left = s === 'p1'
      const x0 = left ? 40 : W - 40 - barW
      const y = 50
      const fill = (frac: number) => (left ? x0 : x0 + barW * (1 - frac))
      // Brush-stroke track, lag, and HP.
      g.roundRect(x0 - 4, y - 4, barW + 8, 24, 12).fill({ color: C.sumiDeep, alpha: 0.85 })
      g.roundRect(fill(this.hpLag[s] / 100), y, (barW * this.hpLag[s]) / 100, 16, 8).fill({ color: C.washi, alpha: 0.5 })
      g.roundRect(fill(this.hpShown[s] / 100), y, (barW * this.hpShown[s]) / 100, 16, 8).fill(PLAYER_COLOR[s])
      for (let i = 1; i < 4; i++) g.moveTo(x0 + (barW * i) / 4, y + 2).lineTo(x0 + (barW * i) / 4, y + 14).stroke({ width: 1, color: C.sumiDeep, alpha: 0.6 })
      // Chakra: thinner gold stroke; glows when an ultimate is affordable.
      const ck = f.chakra / 100
      const cw = barW * 0.7
      const cx0 = left ? x0 : x0 + barW - cw
      g.roundRect(cx0, y + 26, cw, 7, 4).fill({ color: C.sumiDeep, alpha: 0.85 })
      g.roundRect(left ? cx0 : cx0 + cw * (1 - ck), y + 26, cw * ck, 7, 4).fill({ color: C.kinpaku, alpha: ck >= 1 ? 0.75 + 0.25 * Math.sin(this.time * 6) : 0.85 })
    }
    // Status glyphs above heads: built once, toggled per frame (no per-frame Text allocation).
    for (const s of ['p1', 'p2'] as const) {
      const f = b.fighters[s]
      let i = 0
      for (const [status, t] of this.statusGlyphs[s]) {
        t.visible = has(f, status, b.t)
        if (!t.visible) continue
        const p = this.toScreen(this.fighterX(s) + (i++ - 0.5) * 28, this.groundY - 170 - this.lift[s])
        t.position.set(p.x, p.y)
      }
    }
  }

  private readonly statusGlyphs: Record<Slot, Map<Status, Text>> = { p1: new Map(), p2: new Map() }

  private buildStatusGlyphs() {
    for (const s of ['p1', 'p2'] as const) {
      for (const [status, glyph] of Object.entries(STATUS_GLYPH) as [Status, string][]) {
        const t = new Text({ text: glyph, style: { fontFamily: DISPLAY, fontSize: 22, fontWeight: '800', fill: status === 'exposed' ? C.hanko : C.washi } })
        t.anchor.set(0.5)
        t.visible = false
        this.statusGlyphs[s].set(status, t)
        this.statusLayer.addChild(t)
      }
    }
  }

  private stamp(kanji: string, size: number, fill: number, ghost: boolean): Container {
    const c = new Container()
    const g = new Graphics()
    if (ghost) g.roundRect(0, 0, size, size, 6).stroke({ width: 2, color: C.washi, alpha: 0.35 })
    else g.roundRect(0, 0, size, size, 6).fill(fill)
    const t = new Text({ text: kanji, style: { fontFamily: DISPLAY, fontSize: size * 0.58, fontWeight: '800', fill: ghost ? C.washi : C.washi } })
    t.anchor.set(0.5)
    t.position.set(size / 2, size / 2 + 1)
    t.alpha = ghost ? 0.45 : 1
    c.addChild(g, t)
    return c
  }

  private drawStrips(b: Battle) {
    const opp = this.oppSeals
    const key = `${this.playerSeals.join()}|${this.playerNext.join()}|${this.lockPending}|${opp.map((x) => x ?? '?').join()}|${this.W}`
    if (key !== this.stripKey) {
      this.stripKey = key
      this.stripLayer.removeChildren().forEach((c) => c.destroy({ children: true }))
      const size = 54, gap = 10, y = this.H - size - 28
      let x = 40
      for (const s of this.playerSeals) {
        const st = this.stamp(sealById.get(s)!.kanji, size, C.hanko, false)
        st.position.set(x, y)
        this.stripLayer.addChild(st)
        x += size + gap
      }
      // Ghost stamps: what can legally come next. Teaches the move list mid-fight.
      for (const s of this.playerNext.slice(0, 6)) {
        const st = this.stamp(sealById.get(s)!.kanji, size * 0.72, C.hanko, true)
        st.position.set(x, y + size * 0.14)
        this.stripLayer.addChild(st)
        x += size * 0.72 + 6
      }
      {
        let bx = this.W - 40 - size
        for (let i = opp.length - 1; i >= 0; i--) {
          const seal = opp[i]
          const st = this.stamp(seal ? sealById.get(seal)!.kanji : '？', size, C.rokusho, false)
          st.position.set(bx, y)
          this.stripLayer.addChild(st)
          bx -= size + gap
        }
      }
    }
    void b
  }

  destroy() {
    for (const f of this.floaters) f.view.destroy()
    this.ropes.clear()
    this.app.destroy({ removeView: true }, { children: true, texture: true, textureSource: true })
  }
}
