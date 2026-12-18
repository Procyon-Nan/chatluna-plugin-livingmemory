import { it } from 'node:test'
import assert from 'node:assert/strict'
import { refineDreamMemories } from '../src/service/workflows/dream/semantic/refine.ts'
import {
    dreamCandidateWidth,
    type DreamVectorMatrix
} from '../src/service/workflows/dream/semantic/types.ts'
import { validateDreamPlan } from '../src/service/workflows/dream/semantic/validate.ts'
import { LivingMemoryDreamWorkerClient } from '../src/service/workflows/dream/worker/client.ts'

const createMatrix = (rows: number[][]): DreamVectorMatrix => ({
    entryCount: rows.length,
    dimension: rows[0]?.length ?? 0,
    vectors: new Float32Array(rows.flat())
})

it('transfers refinement inputs and retains the main-thread checkpoint', async () => {
    const client = new LivingMemoryDreamWorkerClient(assert.fail)
    await client.start()
    try {
        const checkpoint = Uint32Array.from({ length: 60 }, (_, row) =>
            Math.floor(row / 30)
        )
        const neighbors = new Uint32Array(60 * dreamCandidateWidth)
        for (let row = 0; row < 60; row++) {
            neighbors.set(
                Array.from({ length: 60 }, (_, i) => i).filter(
                    (i) => i !== row
                ),
                row * dreamCandidateWidth
            )
        }
        const input = {
            matrix: createMatrix(
                Array.from({ length: 60 }, (_, row) =>
                    row % 2 === 0 ? [1, 0] : [0, 1]
                )
            ),
            initial: {
                labels: checkpoint.slice(),
                sizes: new Uint32Array([30, 30]),
                clusterCount: 2
            },
            candidates: {
                q: 10,
                counts: new Uint8Array(60).fill(59),
                neighbors
            },
            cancellation: new SharedArrayBuffer(4)
        }
        const expected = refineDreamMemories(structuredClone(input))
        const result = await client.refine(input)
        for (const array of [
            input.matrix.vectors,
            input.initial.labels,
            input.initial.sizes,
            input.candidates.counts,
            input.candidates.neighbors
        ]) {
            assert.equal(array.byteLength, 0)
        }
        assert.equal(checkpoint.length, 60)
        assert.equal(result.outcome, expected.outcome)
        if (result.outcome === 'refined' && expected.outcome === 'refined') {
            validateDreamPlan(result.plan, 60)
            assert.deepEqual(result.plan, expected.plan)
        }
    } finally {
        await client.stop()
    }
})

it('observes the shared cancellation flag and remains usable', async () => {
    const client = new LivingMemoryDreamWorkerClient(assert.fail)
    await client.start()
    try {
        const cancellation = new SharedArrayBuffer(4)
        Atomics.store(new Int32Array(cancellation), 0, 1)
        await assert.rejects(
            client.bisect({
                matrix: createMatrix([[1, 0]]),
                cancellation
            }),
            /已取消/
        )
        const result = await client.bisect({
            matrix: createMatrix([[1, 0]]),
            cancellation: new SharedArrayBuffer(4)
        })
        assert.deepEqual([...result.plan.sizes], [1])
    } finally {
        await client.stop()
    }
})
