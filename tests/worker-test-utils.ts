import { fileURLToPath } from 'node:url'

export const vectorIndexWorkerPath = fileURLToPath(new URL('../lib/vector-index-worker.mjs', import.meta.url))
export const dreamWorkerPath = fileURLToPath(new URL('../lib/dream-semantic-worker.mjs', import.meta.url))
