import { FEATURE_DIM, FEATURE_VERSION } from './landmarkNormalizer'
import { CLASS_LABELS } from '../shared/skills'
import type { ClassLabel } from './comboStateMachine'

/** Weights exported by ml-pipeline/train.py from a scikit-learn MLPClassifier. */
export interface MlpModel {
  featureVersion: number
  featureDim: number
  classes: string[]
  mean: number[]
  scale: number[]
  /** Row-major weights: W[i * out + j] connects input i to unit j. ReLU on hidden layers, softmax on the last. */
  layers: { in: number; out: number; W: number[]; b: number[] }[]
  /**
   * Optional idle gate, per seal, in standardized space: a prediction whose input sits further than
   * `radius` from that seal's `center` (each axis divided by `spread`) doesn't look like the seal at all, so it reads as idle.
   */
  gate?: Record<string, { center: number[]; spread: number[]; radius: number }>
}

export interface Prediction {
  label: ClassLabel
  confidence: number
}

/** Allocation-free MLP forward pass (~10k multiply-adds, well under 0.1 ms). */
export class SealClassifier {
  readonly classes: readonly ClassLabel[]
  /** Softmax output of the last predict() call, in `classes` order. */
  readonly probs: Float64Array
  private readonly model: MlpModel
  private readonly W: Float64Array[]
  private readonly acts: Float64Array[]
  private readonly input: Float64Array

  constructor(model: MlpModel) {
    if (model.featureVersion !== FEATURE_VERSION) {
      throw new Error(`Model was trained on feature version ${model.featureVersion}; this build extracts ${FEATURE_VERSION}. Retrain it.`)
    }
    if (model.featureDim !== FEATURE_DIM || model.mean.length !== FEATURE_DIM || model.scale.length !== FEATURE_DIM) {
      throw new Error(`Model expects ${model.featureDim} features; this build extracts ${FEATURE_DIM}.`)
    }
    const known = new Set<string>(CLASS_LABELS)
    for (const c of model.classes) if (!known.has(c)) throw new Error(`Unknown class "${c}" in model`)
    if (model.layers.length === 0) throw new Error('Model has no layers')
    let width = FEATURE_DIM
    for (const [i, l] of model.layers.entries()) {
      if (l.in !== width || l.W.length !== l.in * l.out || l.b.length !== l.out) {
        throw new Error(`Layer ${i} shape mismatch`)
      }
      width = l.out
    }
    if (width !== model.classes.length) throw new Error('Output layer size does not match class count')
    for (const [label, g] of Object.entries(model.gate ?? {})) {
      if (!known.has(label) || g.center.length !== FEATURE_DIM || g.spread.length !== FEATURE_DIM) {
        throw new Error(`Gate for "${label}" doesn't match this build`)
      }
    }

    this.model = model
    this.classes = model.classes as ClassLabel[]
    this.W = model.layers.map((l) => Float64Array.from(l.W))
    this.acts = model.layers.map((l) => new Float64Array(l.out))
    this.input = new Float64Array(FEATURE_DIM)
    this.probs = this.acts[this.acts.length - 1]
  }

  predict(features: Float32Array): Prediction {
    const { mean, scale, layers } = this.model
    for (let i = 0; i < FEATURE_DIM; i++) this.input[i] = (features[i] - mean[i]) / scale[i]

    let x: Float64Array = this.input
    for (let k = 0; k < layers.length; k++) {
      const { in: n, out: m, b } = layers[k]
      const W = this.W[k]
      const y = this.acts[k]
      for (let j = 0; j < m; j++) y[j] = b[j]
      for (let i = 0; i < n; i++) {
        const xi = x[i]
        if (xi === 0) continue
        const row = i * m
        for (let j = 0; j < m; j++) y[j] += xi * W[row + j]
      }
      if (k < layers.length - 1) for (let j = 0; j < m; j++) if (y[j] < 0) y[j] = 0
      x = y
    }

    // Stable softmax in place.
    let max = -Infinity
    for (const v of x) if (v > max) max = v
    let sum = 0
    for (let j = 0; j < x.length; j++) sum += x[j] = Math.exp(x[j] - max)
    let best = 0
    for (let j = 0; j < x.length; j++) {
      x[j] /= sum
      if (x[j] > x[best]) best = j
    }
    const label = this.classes[best]
    const g = this.model.gate?.[label]
    if (g) {
      let d2 = 0
      for (let i = 0; i < FEATURE_DIM; i++) {
        const v = (this.input[i] - g.center[i]) / g.spread[i]
        d2 += v * v
      }
      if (d2 > g.radius * g.radius) return { label: 'idle', confidence: x[best] }
    }
    return { label, confidence: x[best] }
  }
}

// Glob import: the build doesn't fail before a model exists, and Vite HMR swaps the
// model in as soon as train.py writes the file.
const bundled = import.meta.glob<MlpModel>('./model/gesture-mlp.json', { eager: true, import: 'default' })

/** The model shipped with the build, or null if none has been trained yet. */
export function loadBundledModel(): MlpModel | null {
  return Object.values(bundled)[0] ?? null
}
