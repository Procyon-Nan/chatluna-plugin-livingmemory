import { after, before, it, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
    access,
    cp,
    mkdtemp,
    readFile,
    readdir,
    rename,
    rm,
    writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { VectorIndexDirectorySwitch } from '../src/service/vector_index/directory_switch.ts'
import { VECTOR_INDEX_SCHEMA_VERSION } from '../src/service/vector_index/worker/schema.ts'
import type { MemoryVectorIndexManifest } from '../src/contracts/vector_index.ts'
import { LivingMemoryVectorIndexWorkerClient } from '../src/service/vector_index/worker_client.ts'
import type { VectorIndexDocument, VectorIndexReplaceUpsert } from '../src/service/vector_index/worker_protocol.ts'

let temporaryDirectory: string

before(async () => {
    temporaryDirectory = await mkdtemp(
        resolve(tmpdir(), 'living-memory-vector-worker-test-')
    )
})

after(async () => {
    await rm(temporaryDirectory, { recursive: true, force: true })
})

const createManifest = (): MemoryVectorIndexManifest => ({
    schemaVersion: VECTOR_INDEX_SCHEMA_VERSION,
    embeddingModelId: 'test-embedding-model',
    dimension: 3,
    storageEngine: 'pglite-pgvector',
    vectorExtensionVersion: '0.8.7',
    generation: 'test-generation',
    builtAt: Date.now()
})

function createWorker(t: TestContext) {
    const worker = new LivingMemoryVectorIndexWorkerClient(assert.fail, assert.fail)
    t.after(() => worker.dispose())
    return worker
}

const createDocument = (memoryId: string, contentHash = `content-${memoryId}`): VectorIndexDocument => ({
    memoryId,
    presetId: 'preset-a',
    sourceConversationId: null,
    status: 'active',
    type: 'fact',
    contentHash,
    keywordsHash: `keywords-${memoryId}`,
    keywords: [],
    updatedAt: Date.now()
})

const replace = (
    document: VectorIndexDocument,
    values: number[]
): VectorIndexReplaceUpsert => ({
    vectorAction: 'replace',
    document,
    vector: new Float32Array(values)
})

it('rolls back a complete mutation batch when one upsert fails', async t => {
    const client = createWorker(t)
    const formalPath = resolve(temporaryDirectory, 'atomic')
    const rebuildPath = resolve(temporaryDirectory, 'atomic-rebuild')
    const previousPath = resolve(temporaryDirectory, 'atomic-previous')
    await client.open(formalPath, previousPath)
    await client.openRebuildDatabase(rebuildPath, createManifest())
    await client.appendRebuildBatch('preset-a', [
        replace(createDocument('stable-memory'), [1, 0, 0])
    ])
    await client.validateAndCloseRebuildDatabase(1)
    const directories = new VectorIndexDirectorySwitch(assert.fail)
    await directories.activate(formalPath, rebuildPath, previousPath)
    await client.openCandidate(formalPath)
    await directories.cleanup(previousPath, 'previous index cleanup')

    await assert.rejects(
        client.applyMutation({
            presetId: 'preset-a',
            upserts: [
                replace(createDocument('stable-memory', 'changed-content'), [0, 1, 0]),
                {
                    vectorAction: 'preserve',
                    document: createDocument('missing-memory')
                }
            ],
            deletes: []
        }),
        /cannot preserve missing vector/
    )

    const vectors = await client.readVectorSnapshot('preset-a', [
        'stable-memory'
    ])
    assert.deepEqual([...vectors.items[0].vector], [1, 0, 0])
    const inventory = await client.readInventoryPage('preset-a', null, 10)
    assert.equal(inventory.items[0].contentHash, 'content-stable-memory')
})

it('recovers files left by an interrupted rebuild switch', async t => {
    const formalPath = resolve(temporaryDirectory, 'recovery')
    const rebuildPath = resolve(temporaryDirectory, 'recovery-rebuild')
    const previousPath = resolve(temporaryDirectory, 'recovery-previous')
    const first = createWorker(t)
    await first.open(formalPath, previousPath)
    await first.openRebuildDatabase(rebuildPath, createManifest())
    await first.appendRebuildBatch('preset-a', [
        replace(createDocument('retained-memory'), [1, 0, 0])
    ])
    await first.validateAndCloseRebuildDatabase(1)
    await first.dispose()

    await rename(rebuildPath, previousPath)
    const recovered = createWorker(t)
    const inspection = await recovered.open(formalPath, previousPath)
    assert.equal(inspection.manifest?.generation, 'test-generation')
    assert.equal(inspection.indexedCount, 1)
    await recovered.dispose()

    await cp(formalPath, previousPath, { recursive: true })
    const cleaned = createWorker(t)
    await cleaned.open(formalPath, previousPath)
    await assert.rejects(access(previousPath), { code: 'ENOENT' })
})

it('rejects an unreadable recovered index and preserves its contents', async t => {
    const formalPath = resolve(temporaryDirectory, 'unreadable-recovery')
    const previousPath = resolve(
        temporaryDirectory,
        'unreadable-recovery-previous'
    )
    const originalContent = 'unreadable recovered index'
    await writeFile(previousPath, originalContent)

    const client = createWorker(t)
    await assert.rejects(client.open(formalPath, previousPath))

    assert.equal(await readFile(formalPath, 'utf8'), originalContent)
    assert.equal(
        (await readdir(temporaryDirectory)).some((name) =>
            name.startsWith('unreadable-recovery.failed-')
        ),
        false
    )
})
