// Self-hosts MediaPipe: copies the pinned wasm out of node_modules and downloads the hand
// model once, so the game never depends on a CDN at runtime.
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm')
const out = join(root, 'public', 'mediapipe')
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task'

await mkdir(join(out, 'wasm'), { recursive: true })
for (const f of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']) {
  await copyFile(join(src, f), join(out, 'wasm', f))
}

const modelPath = join(out, 'hand_landmarker.task')
const exists = await stat(modelPath).then((s) => s.size > 0, () => false)
if (!exists) {
  const res = await fetch(MODEL_URL)
  if (!res.ok) throw new Error(`Model download failed: HTTP ${res.status}`)
  await writeFile(modelPath, Buffer.from(await res.arrayBuffer()))
}
console.log('MediaPipe assets ready in public/mediapipe')
