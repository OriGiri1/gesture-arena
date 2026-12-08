/** One place that turns a tracker frame into a seal prediction, shared by Trainer, Dojo and Battle. */
import { loadBundledModel, SealClassifier } from './classifier'
import { extractFeatures, type Hand } from './landmarkNormalizer'
import type { SealPipeline } from './comboStateMachine'
import type { TrackerFrame } from './handTracker'

export let classifier: SealClassifier | null = null
/** Why the bundled model couldn't load ('' when it loaded or simply doesn't exist yet). */
export let modelError = ''
try {
  const model = loadBundledModel()
  classifier = model ? new SealClassifier(model) : null
} catch (e) {
  modelError = e instanceof Error ? e.message : String(e)
}

/** Classifies one frame into `pipeline` (no hands = idle) and returns the hands for drawing. */
export function readFrame(f: TrackerFrame, feats: Float32Array, pipeline: SealPipeline): Hand[] {
  const hands = f.result.landmarks as Hand[]
  readHands(hands, f, feats, pipeline)
  return hands
}

/** Same as readFrame for a subset of the frame's hands (one player's side in Local 2P). */
export function readHands(hands: Hand[], f: TrackerFrame, feats: Float32Array, pipeline: SealPipeline): void {
  if (hands.length === 0 || !classifier) pipeline.push('idle', 1, f.t)
  else {
    extractFeatures(hands, f.width, f.height, feats)
    const pred = classifier.predict(feats)
    pipeline.push(pred.label, pred.confidence, f.t)
  }
}

/** MediaPipe hand skeleton as joint chains (wrist 0; thumb 1-4; index 5-8; middle 9-12; ring 13-16; pinky 17-20). */
export const HAND_CHAINS: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [0, 17, 18, 19, 20], [5, 9, 13, 17],
]
