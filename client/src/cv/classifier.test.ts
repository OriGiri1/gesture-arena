import { describe, expect, it } from 'vitest'
import { SealClassifier, type MlpModel } from './classifier'
import { FEATURE_DIM, FEATURE_VERSION } from './landmarkNormalizer'
import { CLASS_LABELS } from '../shared/skills'

function biasOnlyModel(bias: number[]): MlpModel {
  return {
    featureVersion: FEATURE_VERSION,
    featureDim: FEATURE_DIM,
    classes: [...CLASS_LABELS],
    mean: new Array(FEATURE_DIM).fill(0),
    scale: new Array(FEATURE_DIM).fill(1),
    layers: [{ in: FEATURE_DIM, out: CLASS_LABELS.length, W: new Array(FEATURE_DIM * CLASS_LABELS.length).fill(0), b: bias }],
  }
}

describe('SealClassifier', () => {
  it('returns softmax probabilities and the top label', () => {
    const bias = CLASS_LABELS.map((_, i) => (i === 2 ? 5 : 0))
    const c = new SealClassifier(biasOnlyModel(bias))
    const pred = c.predict(new Float32Array(FEATURE_DIM))
    expect(pred.label).toBe(CLASS_LABELS[2])
    const sum = c.probs.reduce((a, b) => a + b, 0)
    expect(sum).toBeCloseTo(1, 10)
    expect(pred.confidence).toBeCloseTo(Math.exp(5) / (Math.exp(5) + 12), 10)
  })

  it('gate turns a seal that sits outside its radius into idle', () => {
    const bias = CLASS_LABELS.map((_, i) => (i === 2 ? 5 : 0))
    const m = biasOnlyModel(bias)
    const seal = CLASS_LABELS[2]
    m.gate = { [seal]: { center: new Array(FEATURE_DIM).fill(0), spread: new Array(FEATURE_DIM).fill(1), radius: 2 } }
    const c = new SealClassifier(m)
    expect(c.predict(new Float32Array(FEATURE_DIM)).label).toBe(seal)
    const far = new Float32Array(FEATURE_DIM).fill(1) // distance sqrt(175) > 2
    expect(c.predict(far).label).toBe('idle')
    expect(c.probs[2]).toBeCloseTo(Math.exp(5) / (Math.exp(5) + 12), 10) // raw probabilities untouched
  })

  it('refuses a model trained on another feature version', () => {
    const m = { ...biasOnlyModel(new Array(13).fill(0)), featureVersion: FEATURE_VERSION + 1 }
    expect(() => new SealClassifier(m)).toThrow(/Retrain/)
  })

  it('refuses mismatched layer shapes', () => {
    const m = biasOnlyModel(new Array(13).fill(0))
    m.layers[0].b = [0]
    expect(() => new SealClassifier(m)).toThrow(/shape/)
  })

  // Written by ml-pipeline/test_train.py: sklearn's predict_proba on random inputs.
  type Fixture = { model: MlpModel; inputs: number[][]; probs: number[][] }
  const fx = Object.values(import.meta.glob<Fixture>('./model/mlp-parity.fixture.json', { eager: true, import: 'default' }))[0]
  it.runIf(fx !== undefined)('matches scikit-learn predict_proba within 1e-5', () => {
    const c = new SealClassifier(fx.model)
    fx.inputs.forEach((x, n) => {
      c.predict(Float32Array.from(x))
      fx.probs[n].forEach((p, j) => expect(Math.abs(c.probs[j] - p)).toBeLessThan(1e-5))
    })
  })
})
