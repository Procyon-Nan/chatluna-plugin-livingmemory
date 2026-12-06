import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { Context } from 'cordis'
import type {} from '@chatluna/ai-runtime/ops'
import type {} from '@chatluna/core'
import type { MemoryVectorIndexManifest } from '../../contracts/vector_index.ts'
import { isModelConfigured } from '../shared/utils.ts'
import {
    type EmbeddingsLike,
    probeVectorIndexDimension,
    type VectorIndexEmbeddingContext
} from './embedding.ts'
import { LivingMemoryVectorIndexError } from './errors.ts'
import type { VectorIndexOperationGate } from './operation_gate.ts'
import {
    reconcileVectorIndexPreset,
    type VectorIndexReconcileRepository
} from './reconcile.ts'
import {
    rebuildVectorIndex,
    type VectorIndexRebuildRepository
} from './rebuild.ts'
import type { LivingMemoryVectorIndexWorkerClient } from './worker_client.ts'
import type { VectorIndexInspection } from './worker_protocol.ts'
import type { LivingMemoryLogger } from '../logging/logger.ts'

const VECTOR_STORAGE_ENGINE = 'pglite-pgvector' as const
const GLOBAL_INDEX_JOB_PRESET = '*'

export interface LivingMemoryVectorIndexRepository
    extends
        VectorIndexRebuildRepository,
        VectorIndexReconcileRepository {
    countEntries(): Promise<number>
}

interface VectorIndexMaintenanceOptions {
    ctx: Context
    config: { embeddingModel: string; debug: boolean }
    repository: LivingMemoryVectorIndexRepository
    worker: () => LivingMemoryVectorIndexWorkerClient
    operationGate: VectorIndexOperationGate
    schemaVersion: number
    indexDirectory: string
    finalizeRebuild: (
        input: {
            rebuildDatabaseDirectory: string
            expectedCount: number
            manifest: MemoryVectorIndexManifest
        },
        transferCleanupOwnership: () => void
    ) => Promise<VectorIndexInspection>
    shouldStop: () => boolean
    onCurrentJobChanged: (jobId: string | null) => void
    onInspection: (inspection: VectorIndexInspection) => void
    onEmbeddingContext: (context: VectorIndexEmbeddingContext) => void
    logger: LivingMemoryLogger
}

export class LivingMemoryVectorIndexMaintenance {
    constructor(private readonly options: VectorIndexMaintenanceOptions) {}

    private async runOperation(
        label: string,
        presetId: string,
        reason: string,
        operation: (id: string) => Promise<string>,
        { id = randomUUID(), failureLevel = 'error' }: { id?: string; failureLevel?: 'warn' | 'error' } = {}
    ) {
        const logger = this.options.logger.with({ jobId: id, presetId })
        this.options.onCurrentJobChanged(id)
        try {
            logger.summary(label + '开始', `预设：${presetId}; 原因：${reason}`)
            const detail = await operation(id)
            logger.summary(label + '完成', `预设：${presetId}; ${detail}`)
        } catch (error) {
            logger.summary(label + '失败', `预设：${presetId}; 任务：${id}`, failureLevel, error)
            if (failureLevel === 'error') throw error
        } finally {
            this.options.onCurrentJobChanged(null)
        }
    }

    async initialize(inspection: VectorIndexInspection) {
        const { embeddings, dimension } = await this.createEmbeddingContext()
        const rebuildReason = this.resolveRebuildReason(inspection, dimension)
        if (rebuildReason !== null) {
            await this.runRebuildJob(embeddings, dimension, rebuildReason)
        } else {
            await this.runReconcileJob(embeddings, dimension)
        }
        await this.maintainDreamAnnIndex()
    }

    async rebuild(reason: string) {
        const { embeddings, dimension } = await this.createEmbeddingContext()
        await this.runRebuildJob(embeddings, dimension, reason)
        await this.maintainDreamAnnIndex()
    }

    private async maintainDreamAnnIndex() {
        if (this.options.shouldStop()) return
        await this.runOperation(
            'Dream 近邻索引维护',
            GLOBAL_INDEX_JOB_PRESET,
            '启动或重建',
            async () => {
                const { built } =
                    await this.options.operationGate.runExclusive(() =>
                        this.options.worker().buildDreamAnnIndex()
                    )
                return `近邻索引：${built ? '已构建' : '复用已有索引'}`
            },
            { failureLevel: 'warn' }
        )
    }

    async reconcilePreset(presetId: string, id: string, reason: string) {
        await this.runOperation('索引对账', presetId, reason, async () => {
            const { embeddings, dimension } =
                await this.createEmbeddingContext()
            const indexedCount = await this.options.operationGate.runExclusive(
                () =>
                    reconcileVectorIndexPreset({
                        presetId,
                        repository: this.options.repository,
                        worker: this.options.worker(),
                        embeddings,
                        dimension,
                        shouldStop: this.options.shouldStop
                    })
            )
            const inspection = await this.options.worker().inspect()
            this.options.onInspection(inspection)
            return `处理记忆：${indexedCount} 条`
        }, { id })
    }

    private async createEmbeddings(): Promise<EmbeddingsLike> {
        const { ctx, config } = this.options
        if (!isModelConfigured(config.embeddingModel)) {
            throw new LivingMemoryVectorIndexError(
                'embedding-unavailable',
                'unavailable',
                'vector index embedding model is not configured'
            )
        }
        const model = config.embeddingModel
        return {
            embedDocuments: async (texts: string[]) => {
                if (texts.length === 0) return []
                const result = await ctx.chatluna.embed(texts, { model })
                return result.embeddings.map((vector) => [...vector])
            },
            embedQuery: async (text: string) => {
                const result = await ctx.chatluna.embed(text, { model })
                const vector = result.embeddings[0]
                if (vector === undefined) {
                    throw new LivingMemoryVectorIndexError(
                        'embedding-unavailable',
                        'unavailable',
                        `vector index embedding unavailable: model=${model}`
                    )
                }
                return [...vector]
            }
        }
    }

    private async createEmbeddingContext() {
        const embeddings = await this.createEmbeddings()
        const dimension = await probeVectorIndexDimension(embeddings)
        const context: VectorIndexEmbeddingContext = {
            embeddings,
            dimension
        }
        this.options.onEmbeddingContext(context)
        return context
    }

    private resolveRebuildReason(
        inspection: VectorIndexInspection,
        dimension: number
    ) {
        const { config, schemaVersion } = this.options
        if (inspection.manifest === null) {
            return 'index manifest is missing'
        }
        if (inspection.manifest.storageEngine !== VECTOR_STORAGE_ENGINE) {
            return (
                'vector index storage engine changed: expected=' +
                VECTOR_STORAGE_ENGINE +
                ', actual=' +
                inspection.manifest.storageEngine
            )
        }
        if (inspection.vectorExtensionVersion !== inspection.availableVectorExtensionVersion) {
            return `pgvector version changed: installed=${inspection.vectorExtensionVersion}, available=${inspection.availableVectorExtensionVersion}`
        }
        if (
            inspection.vectorExtensionVersion !==
            inspection.manifest.vectorExtensionVersion
        ) {
            return (
                `manifest pgvector version changed: ` +
                `manifest=${inspection.manifest.vectorExtensionVersion}, ` +
                `runtime=${inspection.vectorExtensionVersion}`
            )
        }

        const manifest = inspection.manifest
        if (manifest.schemaVersion !== schemaVersion) {
            return (
                `schema version changed: expected=${schemaVersion}, ` +
                `actual=${manifest.schemaVersion}`
            )
        }
        if (manifest.embeddingModelId !== config.embeddingModel) {
            return (
                `embedding model changed: expected=${config.embeddingModel}, ` +
                `actual=${manifest.embeddingModelId}`
            )
        }
        if (manifest.dimension !== dimension) {
            return (
                `embedding dimension changed: expected=${dimension}, ` +
                `actual=${manifest.dimension}`
            )
        }
        return null
    }

    private async runRebuildJob(
        embeddings: EmbeddingsLike,
        dimension: number,
        reason: string
    ) {
        const {
            config,
            repository,
            indexDirectory,
            schemaVersion,
            operationGate
        } = this.options
        await this.runOperation(
            '索引重建',
            GLOBAL_INDEX_JOB_PRESET,
            reason,
            async (id) => {
                const manifest: MemoryVectorIndexManifest = {
                    schemaVersion,
                    embeddingModelId: config.embeddingModel,
                    dimension,
                    storageEngine: VECTOR_STORAGE_ENGINE,
                    vectorExtensionVersion: (
                        await this.options.worker().inspect()
                    ).availableVectorExtensionVersion,
                    generation: randomUUID(),
                    builtAt: Date.now()
                }
                const rebuildDatabaseDirectory = resolve(
                    indexDirectory,
                    `vector-index.rebuild-${id}.pglite`
                )
                const inspection = await rebuildVectorIndex({
                    repository,
                    worker: this.options.worker(),
                    embeddings,
                    dimension,
                    manifest,
                    rebuildDatabaseDirectory,
                    shouldStop: this.options.shouldStop,
                    onProgress: async (progress) => {
                        const detail = `已处理 ${progress.completed}/${progress.total} 条记忆`
                        this.options.logger.diagnosticSummary(() => ({
                            event: '索引重建进度',
                            detail: `${detail}; 本批耗时：${(progress.batchDuration / 1000).toFixed(3)} 秒; 总耗时：${(progress.totalDuration / 1000).toFixed(3)} 秒`
                        }))
                    },
                    finalize: (transferCleanupOwnership) =>
                        operationGate.runExclusive(async () => {
                            await this.reconcileAllPresets(embeddings, dimension)
                            const expectedCount =
                                await repository.countEntries()
                            return this.options.finalizeRebuild(
                                {
                                    rebuildDatabaseDirectory,
                                    expectedCount,
                                    manifest
                                },
                                transferCleanupOwnership
                            )
                        })
                })
                this.options.onInspection(inspection)
                return `处理记忆：${inspection.indexedCount} 条`
            }
        )
    }

    private async runReconcileJob(
        embeddings: EmbeddingsLike,
        dimension: number
    ) {
        await this.runOperation(
            '索引对账',
            GLOBAL_INDEX_JOB_PRESET,
            '启动',
            async () => {
                await this.options.operationGate.runExclusive(() =>
                    this.reconcileAllPresets(embeddings, dimension)
                )
                const inspection = await this.options.worker().inspect()
                this.options.onInspection(inspection)
                return `处理记忆：${inspection.indexedCount} 条`
            }
        )
    }

    private async reconcileAllPresets(
        embeddings: EmbeddingsLike,
        dimension: number
    ) {
        const { repository } = this.options
        const inspection = await this.options.worker().inspect()
        const sourcePresetIds = await repository.listEntryPresetIds()
        const presetIds = new Set(sourcePresetIds)
        for (const inventory of inspection.inventory) {
            presetIds.add(inventory.presetId)
        }
        // 状态行里的预设也要对账：只剩状态行的孤儿由 total=0 的 clearPreset 删除，
        // 否则残留的非终态行会把全局状态永远拖在 building/dirty。
        for (const preset of inspection.presets) {
            presetIds.add(preset.presetId)
        }

        for (const presetId of [...presetIds].sort()) {
            await reconcileVectorIndexPreset({
                presetId,
                repository,
                worker: this.options.worker(),
                embeddings,
                dimension,
                shouldStop: this.options.shouldStop
            })
        }
    }
}
