import { it } from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { vector } from '@electric-sql/pglite-pgvector'
import {
    buildDreamAnnIndex,
    queryDreamNeighbors
} from '../src/service/vector_index/worker/dream_ann.ts'
import { createVectorIndexSchema, VECTOR_INDEX_SCHEMA_VERSION } from '../src/service/vector_index/worker/schema.ts'

async function initializeSchema(database: PGlite, dimension: number) {
    await database.exec('CREATE EXTENSION vector')
    await createVectorIndexSchema(database, {
        schemaVersion: VECTOR_INDEX_SCHEMA_VERSION,
        embeddingModelId: 'test',
        dimension,
        storageEngine: 'pglite-pgvector',
        vectorExtensionVersion: '0.8.7',
        generation: 'generation-1',
        builtAt: Date.now()
    })
}

for (const dimension of [4000, 4001]) {
    it(`builds, reuses and queries the Dream index at ${dimension} dimensions`, { timeout: 60_000 }, async () => {
        const database = await PGlite.create({ extensions: { vector } })
        try {
            await initializeSchema(database, dimension)
            // 前三维让余弦距离和汉明距离各自选出不同的第一名。
            await database.exec(`
                INSERT INTO lm_index_memory
                SELECT id, preset, 'conversation', status, 'fact', id, '', 0,
                       (prefix || array_fill(0::real, ARRAY[${dimension} - 3]))::vector
                FROM (VALUES
                    ('source', 'preset', 'active', ARRAY[1,1,0.01]::real[]),
                    ('other', 'other', 'active', ARRAY[1,1,0.01]::real[]),
                    ('archived', 'preset', 'archived', ARRAY[1,1,0.01]::real[]),
                    ('cosine', 'preset', 'active', ARRAY[1,1,-0.01]::real[]),
                    ('hamming', 'preset', 'active', ARRAY[0.01,0.01,1]::real[])
                ) AS fixtures(id, preset, status, prefix)
            `)
            assert.deepEqual(await buildDreamAnnIndex(database), { built: true })
            assert.deepEqual(await buildDreamAnnIndex(database), { built: false })

            const queryVector = new Float32Array(dimension)
            queryVector.set([1, 1, 0.01])
            const result = await queryDreamNeighbors(database, [{
                sourceIndex: 0,
                presetId: 'preset',
                generation: 'generation-1',
                sourceMemoryId: 'source',
                vector: queryVector,
                limit: 5,
                efSearch: 40
            }], new Int32Array(new SharedArrayBuffer(4)))
            assert.deepEqual(
                result.rows[0].hits.map(hit => hit.memoryId),
                dimension === 4000 ? ['cosine', 'hamming'] : ['hamming', 'cosine']
            )
        } finally {
            await database.close()
        }
    })
}
