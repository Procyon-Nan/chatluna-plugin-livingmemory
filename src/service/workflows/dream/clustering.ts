import type {
    DreamVectorProvider,
    VectorSnapshot
} from '../../../contracts/vector_index.ts'
import type { DreamMemoryEntryRecord } from '../../../contracts/workflows.ts'
import { createMemoryContentHash } from '../../vector_index/hashes.ts'
import type { DreamBatch } from './types.ts'
import type { DreamWorkerRunner } from './worker/protocol.ts'
import {
    dreamBatchSize,
    dreamCandidateWidth,
    dreamNeighborCount,
    type DreamVectorMatrix
} from './semantic/types.ts'
import { validateDreamPlan } from './semantic/validate.ts'
import { collectDreamCandidates } from './semantic/candidates.ts'

const vectorReadPageSize = 256
const maxNumericWorkingSetBytes = 128 * 1024 * 1024

export class DreamClusterer {
    constructor(
        private readonly vectors: DreamVectorProvider,
        private readonly worker: DreamWorkerRunner
    ) {}

    async buildClusters(
        presetId: string,
        entries: DreamMemoryEntryRecord[],
        signal?: AbortSignal
    ): Promise<DreamBatch[]> {
        if (entries.length === 0) return []
        const sorted = [...entries].sort((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0
        )
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i - 1].id === sorted[i].id) {
                throw new Error(`Dream 目标记忆 ID 重复：${sorted[i].id}`)
            }
        }
        signal?.throwIfAborted()
        const firstPage = await this.vectors.readVectorSnapshot(
            presetId,
            sorted.slice(0, vectorReadPageSize).map((entry) => entry.id),
            signal
        )
        const { dimension, embeddingModelId, generation } = firstPage
        const entryCount = sorted.length
        // 包含矩阵、算法临时数组、排序空间、读页和返回标签的同时存活量。
        const initialBytes =
            4 * entryCount * dimension +
            48 * entryCount +
            32 * dimension +
            12 * Math.ceil(entryCount / dreamBatchSize) +
            4 * Math.min(entryCount, vectorReadPageSize) * dimension
        // 构图峰值含候选、top-q、排序键与次序、CSR 和标签检查点。
        const refineBytes =
            4 * entryCount * dimension +
            entryCount *
                (4 * dreamCandidateWidth + 1 + 64 * dreamNeighborCount + 96) +
            32 * Math.ceil(entryCount / dreamBatchSize) +
            16 * dimension +
            1024
        const numericBytes = Math.max(initialBytes, refineBytes)
        if (
            !Number.isInteger(dimension) ||
            dimension < 1 ||
            !Number.isSafeInteger(numericBytes) ||
            numericBytes > maxNumericWorkingSetBytes
        ) {
            throw new Error(
                `Dream 数值工作集超出预算或维数无效：bytes=${numericBytes}, dimension=${dimension}`
            )
        }
        const matrix: DreamVectorMatrix = {
            entryCount,
            dimension,
            vectors: new Float32Array(entryCount * dimension)
        }
        const writePage = (page: VectorSnapshot, offset: number) => {
            signal?.throwIfAborted()
            if (
                page.embeddingModelId !== embeddingModelId ||
                page.dimension !== dimension ||
                page.generation !== generation
            ) {
                throw new Error('Dream 向量模型、维数或索引代际已变化。')
            }
            if (page.missingMemoryIds.length > 0) {
                throw new Error(
                    `Dream 向量缺失：${page.missingMemoryIds.join(', ')}`
                )
            }
            const items = new Map(
                page.items.map((item) => [item.memoryId, item])
            )
            const end = Math.min(offset + vectorReadPageSize, entryCount)
            for (let row = offset; row < end; row++) {
                const entry = sorted[row]
                const item = items.get(entry.id)!
                if (
                    item.status !== 'active' ||
                    item.contentHash !==
                        createMemoryContentHash(entry.content) ||
                    item.vector.length !== dimension
                ) {
                    throw new Error(
                        `Dream 正文与向量快照不符：memoryId=${entry.id}`
                    )
                }
                matrix.vectors.set(item.vector, row * dimension)
            }
        }
        writePage(firstPage, 0)
        // 已复制的首读页释放向量引用，后续页逐页处理。
        firstPage.items = []
        for (
            let offset = vectorReadPageSize;
            offset < entryCount;
            offset += vectorReadPageSize
        ) {
            signal?.throwIfAborted()
            const page = await this.vectors.readVectorSnapshot(
                presetId,
                sorted
                    .slice(offset, offset + vectorReadPageSize)
                    .map((entry) => entry.id),
                signal
            )
            writePage(page, offset)
        }
        const cancellation = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
        const cancel = () => Atomics.store(new Int32Array(cancellation), 0, 1)
        signal?.addEventListener('abort', cancel, { once: true })
        try {
            signal?.throwIfAborted()
            const initial = await this.worker.bisect({ matrix, cancellation })
            signal?.throwIfAborted()
            let plan = initial.plan
            validateDreamPlan(plan, entryCount)
            if (plan.clusterCount > 1) {
                const { candidates } = await collectDreamCandidates({
                    provider: this.vectors,
                    presetId,
                    generation,
                    entries: sorted,
                    matrix: initial.matrix,
                    initial: plan,
                    signal
                })
                if (candidates) {
                    const refined = await this.worker.refine({
                        matrix: initial.matrix,
                        initial: {
                            labels: plan.labels.slice(),
                            sizes: plan.sizes.slice(),
                            clusterCount: plan.clusterCount
                        },
                        candidates,
                        cancellation
                    })
                    signal?.throwIfAborted()
                    if (refined.outcome === 'refined') {
                        plan = refined.plan
                        validateDreamPlan(plan, entryCount)
                    }
                }
            }
            const clusters: DreamBatch[] = Array.from(
                { length: plan.clusterCount },
                (_, index) => ({ id: `cluster-${index + 1}`, entries: [] })
            )
            sorted.forEach((entry, row) =>
                clusters[plan.labels[row]].entries.push(entry)
            )
            return clusters
        } finally {
            signal?.removeEventListener('abort', cancel)
        }
    }
}
