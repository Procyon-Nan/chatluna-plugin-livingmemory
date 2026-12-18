import { randomUUID } from 'node:crypto'
import type { Logger } from 'cordis'
import { MemoryInputError, missingMemory } from '../memory/errors.ts'
import type {
    LivingMemoryPresetExport,
    LivingMemoryPresetImportResult,
    MemoryEntryRecord,
    MemoryMutationInput,
    MemoryUpdatePatch,
    MemoryScope,
    MemorySourceMessage
} from '../../contracts/memory.ts'
import type {
    MemoryIndexMutationBatch,
    MemoryIndexMutationSink,
    MemoryIndexUpsert
} from '../../contracts/vector_index.ts'
import type {
    AttributedMemoryItem,
    ExtractionMemoryWriter,
    ExtractionPayload
} from '../../contracts/workflows.ts'
import type { LivingMemoryRepository } from '../persistence/repository.ts'
import { DEFAULT_MEMORY_IMPORTANCE } from '../memory/entry_fields.ts'
import { normalizeSpeakerKeys } from '../memory/speaker_identity.ts'
import { SerialTaskQueue } from '../shared/serial_task_queue.ts'
import { formatErrorDetails } from '../shared/utils.ts'
import { LivingMemoryFactsCommittedError, withIndexWarning } from '../vector_index/errors.ts'

type MemoryFactRepository = Pick<
    LivingMemoryRepository,
    | 'appendMemories'
    | 'registerSpeakers'
    | 'resolveScopeSpeakers'
    | 'listPresetSpeakers'
    | 'getEntryById'
    | 'getEntriesByPresetAndIds'
    | 'listArchivedEntriesBefore'
    | 'createMemory'
    | 'updateMemory'
    | 'archiveActiveEntries'
    | 'mergeMemories'
    | 'splitMemory'
    | 'deleteEntries'
    | 'deleteSnapshotsByPreset'
    | 'clearAllByPreset'
    | 'importPresetData'
>

// 批量删除的单批上限：约束 SQL $in 规模与索引同步批次大小。
export const MEMORY_DELETE_BATCH_SIZE = 500
const DAY_MS = 86_400_000
const ARCHIVED_MEMORY_GRACE_PERIOD = 7 * DAY_MS
const ARCHIVED_MEMORY_DECAY_PERIOD = 180 * DAY_MS

export class LivingMemoryMutationService implements ExtractionMemoryWriter {
    private readonly queue = new SerialTaskQueue()

    constructor(
        private readonly repository: MemoryFactRepository,
        private readonly vectorIndex: MemoryIndexMutationSink,
        private readonly logger: Pick<Logger, 'warn'>
    ) {}

    async appendExtractedMemories(
        scope: MemoryScope,
        sourceOriginMessages: MemorySourceMessage[],
        extracted: AttributedMemoryItem[],
        windowSpeakers: ExtractionPayload['speakers']
    ) {
        return this.runPresetMutation(scope.presetId, async () => {
            const people = await this.repository.registerSpeakers(scope.presetId,
                windowSpeakers.map(speaker => ({ ...speaker, speakerKey: randomUUID() })))
            const records = await this.repository.appendMemories(scope, sourceOriginMessages,
                extracted.map(item => ({
                    ...item,
                    speakerKeys: normalizeSpeakerKeys(item.speakerKeys.map(key => people.get(key)!.speakerKey))
                })))
            const warnings = await this.syncCommittedMemoriesToIndex(
                scope.presetId,
                records,
                [],
                '提取'
            )
            const speakers = windowSpeakers.map(speaker => people.get(speaker.speakerKey)!)
            return { memories: records, warnings, speakers }
        })
    }

    async createMemory(
        scope: MemoryScope,
        input: MemoryMutationInput,
        speakerKeys?: string[]
    ) {
        return this.runPresetMutation(scope.presetId, async () => {
            // 落库前预检索引就绪状态：未就绪时立即失败且零副作用。
            // 仅交互式写入预检；appendExtractedMemories 的提取窗口
            // 过期即失，宁可落库后进入 dirty 由对账修复，也不能丢轮次。
            this.vectorIndex.assertPresetReady(scope.presetId)
            const effectiveSpeakerKeys =
                speakerKeys ?? await this.repository.resolveScopeSpeakers(scope)
            await this.requireSpeakers(scope.presetId, effectiveSpeakerKeys)
            const record = await this.repository.createMemory(
                scope,
                input,
                effectiveSpeakerKeys
            )
            await this.syncCommittedMutationToIndex({
                presetId: record.presetId,
                upserts: [this.buildIndexUpsert(record, 'replace')],
                deletes: []
            })
            return record
        })
    }

    async updateMemory(id: string, patch: MemoryUpdatePatch) {
        const current = await this.repository.getEntryById(id)
        if (current === undefined) {
            return null
        }
        return this.runPresetMutation(current.presetId, async () => {
            this.vectorIndex.assertPresetReady(current.presetId)
            // 等待期间目标可被删除，入队后重新读取。
            const latest = await this.repository.getEntryById(id)
            if (latest === undefined) {
                return null
            }
            return this.persistMemoryUpdate(latest, patch)
        })
    }

    async updateActiveMemory(
        presetId: string,
        id: string,
        patch: Omit<MemoryUpdatePatch, 'status'>
    ): Promise<MemoryEntryRecord | null> {
        return this.runPresetMutation(presetId, async () => {
            this.vectorIndex.assertPresetReady(presetId)
            const current = await this.repository.getEntryById(id)
            if (
                current === undefined ||
                current.presetId !== presetId ||
                current.status !== 'active'
            ) {
                return null
            }
            const result = await this.persistMemoryUpdate(current, patch)
            return result?.record ?? null
        })
    }

    // 调用方已持有预设队列并重读目标，此处只复用写入步骤，不再次入队。
    private async persistMemoryUpdate(
        current: MemoryEntryRecord,
        patch: MemoryUpdatePatch
    ) {
        await this.requireSpeakers(current.presetId, patch.speakerKeys)
        const result = await this.repository.updateMemory(current.id, patch)
        if (result === null) {
            return null
        }
        await this.syncCommittedMutationToIndex({
            presetId: result.record.presetId,
            upserts: [
                this.buildIndexUpsert(
                    result.record,
                    result.contentChanged ? 'replace' : 'preserve'
                )
            ],
            deletes: []
        })
        return result
    }

    private async requireSpeakers(presetId: string, speakerKeys?: string[]) {
        const keys = normalizeSpeakerKeys(speakerKeys)
        if (!keys.length) return
        const speakers = await this.repository.listPresetSpeakers(presetId, keys)
        const known = new Set(speakers.map(speaker => speaker.speakerKey))
        const missing = keys.filter(key => !known.has(key))
        if (missing.length) throw new MemoryInputError('未注册的关联用户：' + missing.join('、'))
    }

    async archiveActiveMemories(presetId: string, ids: string[]) {
        const uniqueIds = [...new Set(ids)]
        if (uniqueIds.length === 0) {
            return { archived: 0 }
        }
        return this.runPresetMutation(presetId, async () => {
            this.vectorIndex.assertPresetReady(presetId)
            let snapshotsCleared = false
            const archived = await this.runBatchedMutation(
                uniqueIds,
                async (batchIds) => {
                    const records = await this.repository.archiveActiveEntries(
                        presetId,
                        batchIds
                    )
                    if (records.length === 0) {
                        return 0
                    }
                    if (!snapshotsCleared) {
                        await this.repository.deleteSnapshotsByPreset(presetId)
                        snapshotsCleared = true
                    }
                    await this.syncCommittedMutationToIndex({
                        presetId,
                        upserts: records.map((record) =>
                            this.buildIndexUpsert(record, 'preserve')
                        ),
                        deletes: []
                    })
                    return records.length
                }
            )
            return { archived }
        })
    }

    async splitActiveMemory(
        presetId: string,
        sourceMemoryId: string,
        memories: AttributedMemoryItem[]
    ) {
        if (memories.length < 2) {
            throw new MemoryInputError('拆分结果至少需要两条记忆。')
        }
        return this.runPresetMutation(presetId, async () => {
            this.vectorIndex.assertPresetReady(presetId)
            const source = await this.repository.getEntryById(sourceMemoryId)
            if (
                source === undefined ||
                source.presetId !== presetId ||
                source.status !== 'active'
            ) {
                throw missingMemory(sourceMemoryId)
            }
            await this.requireSpeakers(
                presetId,
                memories.flatMap((memory) => memory.speakerKeys)
            )
            const result = await this.repository.splitMemory(
                presetId,
                sourceMemoryId,
                memories
            )
            const warnings = await this.syncCommittedMemoriesToIndex(
                presetId,
                result.memories,
                [result.archivedSource],
                '拆分'
            )
            return { memories: result.memories, warnings }
        })
    }

    async mergeActiveMemories(
        presetId: string,
        sourceMemoryIds: string[],
        memory: AttributedMemoryItem
    ) {
        const sourceIds = new Set(sourceMemoryIds)
        if (sourceIds.size < 2 || sourceIds.size !== sourceMemoryIds.length) {
            throw new MemoryInputError(
                '合并来源至少需要两条记忆，ID 不得重复。'
            )
        }
        return this.runPresetMutation(presetId, async () => {
            this.vectorIndex.assertPresetReady(presetId)
            const entries = await this.repository.getEntriesByPresetAndIds(
                presetId,
                sourceMemoryIds
            )
            const entryById = new Map(entries.map((entry) => [entry.id, entry]))
            for (const id of sourceMemoryIds) {
                const entry = entryById.get(id)
                if (entry === undefined || entry.status !== 'active') {
                    throw missingMemory(id)
                }
            }
            await this.requireSpeakers(presetId, memory.speakerKeys)
            const result = await this.repository.mergeMemories(
                presetId,
                sourceMemoryIds,
                memory
            )
            const warnings = await this.syncCommittedMemoriesToIndex(
                presetId,
                [result.memory],
                result.archivedSources,
                '合并'
            )
            return { memory: result.memory, warnings }
        })
    }

    private async syncCommittedMemoriesToIndex(
        presetId: string,
        created: MemoryEntryRecord[],
        archived: MemoryEntryRecord[],
        operation: '合并' | '拆分' | '提取'
    ): Promise<string[]> {
        const warnings: string[] = []
        await withIndexWarning(this.syncCommittedMutationToIndex({
            presetId,
            upserts: [
                ...created.map(record => this.buildIndexUpsert(record, 'replace')),
                ...archived.map(record => this.buildIndexUpsert(record, 'preserve'))
            ],
            deletes: []
        }), warnings, operation)
        return warnings
    }

    async deleteMemories(presetId: string, ids: string[]) {
        const uniqueIds = [...new Set(ids)]
        if (uniqueIds.length === 0) {
            return { deleted: 0 }
        }
        return this.runPresetMutation(presetId, async () => {
            this.vectorIndex.assertPresetReady(presetId)
            const deleted = await this.runBatchedMutation(
                uniqueIds,
                async (batchIds) => {
                    const records =
                        await this.repository.getEntriesByPresetAndIds(
                            presetId,
                            batchIds
                        )
                    const validIds = records.filter(record => record.status === 'archived').map(record => record.id)
                    if (validIds.length === 0) {
                        return 0
                    }
                    await this.repository.deleteEntries(presetId, validIds)
                    await this.syncCommittedMutationToIndex({
                        presetId,
                        upserts: [],
                        deletes: validIds.map((id) => ({ id, presetId }))
                    })
                    return validIds.length
                }
            )
            return { deleted }
        })
    }

    async deleteExpiredArchivedMemories(presetId: string, now: Date) {
        return this.runPresetMutation(presetId, async () => {
            this.vectorIndex.assertPresetReady(presetId)
            const records = await this.repository.listArchivedEntriesBefore(
                presetId,
                new Date(now.getTime() - ARCHIVED_MEMORY_GRACE_PERIOD)
            )
            const expiredIds = records
                .filter((record) => {
                    const importance =
                        record.importance ?? DEFAULT_MEMORY_IMPORTANCE
                    return (
                        record.updatedAt.getTime() +
                            ARCHIVED_MEMORY_GRACE_PERIOD +
                            importance * ARCHIVED_MEMORY_DECAY_PERIOD <=
                        now.getTime()
                    )
                })
                .map((record) => record.id)

            const deleted = await this.runBatchedMutation(
                expiredIds,
                async (batchIds) => {
                    await this.repository.deleteEntries(presetId, batchIds)
                    await this.syncCommittedMutationToIndex({
                        presetId,
                        upserts: [],
                        deletes: batchIds.map((id) => ({ id, presetId }))
                    })
                    return batchIds.length
                }
            )
            return { deleted }
        })
    }

    /**
     * 清空预设不做索引就绪预检：预检的目的是不让主数据与索引脱节，而清空本身
     * 就是把两边一起重置，索引损坏时它正是恢复手段。导入同理，写入后走对账
     * 重建索引，不依赖预检。
     */
    async clearPresetData(presetId: string) {
        await this.runPresetMutation(presetId, async () => {
            await this.repository.clearAllByPreset(presetId)
            try {
                await this.vectorIndex.clearPreset(presetId)
            } catch (error) {
                throw this.factsCommittedError(presetId, error)
            }
        })
    }

    async importPreset(
        targetPresetId: string,
        data: LivingMemoryPresetExport
    ): Promise<LivingMemoryPresetImportResult> {
        return this.runPresetMutation(targetPresetId, async () => {
            const result = await this.repository.importPresetData(
                targetPresetId,
                data
            )
            try {
                const indexJob = await this.vectorIndex.reconcilePreset(
                    targetPresetId,
                    'preset import'
                )
                return { ...result, indexJobId: indexJob.id }
            } catch (error) {
                throw this.factsCommittedError(targetPresetId, error)
            }
        })
    }

    private async syncCommittedMutationToIndex(
        batch: MemoryIndexMutationBatch
    ) {
        try {
            await this.vectorIndex.applyMutation(batch)
        } catch (error) {
            // 事实已提交而索引同步失败：调度一次后台对账自愈，
            // 把 preset 从 dirty 恢复到 ready，避免召回持续失败直到重启。
            this.scheduleIndexReconcile(batch.presetId)
            throw this.factsCommittedError(batch.presetId, error)
        }
    }

    private scheduleIndexReconcile(presetId: string) {
        this.vectorIndex
            .reconcilePreset(presetId, 'mutation index sync failure')
            .catch((error: unknown) => {
                this.logger.warn(`索引对账调度失败，预设 ${presetId} %o`, error)
            })
    }

    /**
     * 按 MEMORY_DELETE_BATCH_SIZE 将 id 切片，逐批执行 applyBatch 并累加其
     * 返回的处理条数。批大小、切片与计数的单点：三处批量归档/删除只描述
     * 每批做什么，SQL $in 规模与索引同步批次的约束集中在此维护。
     */
    private async runBatchedMutation(
        ids: string[],
        applyBatch: (batchIds: string[]) => Promise<number>
    ): Promise<number> {
        let processed = 0
        for (
            let start = 0;
            start < ids.length;
            start += MEMORY_DELETE_BATCH_SIZE
        ) {
            processed += await applyBatch(
                ids.slice(start, start + MEMORY_DELETE_BATCH_SIZE)
            )
        }
        return processed
    }

    private runPresetMutation<T>(presetId: string, task: () => Promise<T>) {
        return this.queue.run(presetId, async () => {
            await this.vectorIndex.waitForMaintenance()
            return task()
        })
    }

    private buildIndexUpsert(
        record: MemoryEntryRecord,
        vectorAction: MemoryIndexUpsert['vectorAction']
    ): MemoryIndexUpsert {
        return {
            document: {
                id: record.id,
                presetId: record.presetId,
                sourceConversationId: record.sourceConversationId,
                status: record.status,
                type: record.type,
                content: record.content,
                keywords: record.keywords,
                updatedAt: record.updatedAt
            },
            vectorAction
        }
    }

    private factsCommittedError(presetId: string, error: unknown) {
        return new LivingMemoryFactsCommittedError(
            `memory facts committed but vector index synchronization failed: ` +
                `preset=${presetId}: ${formatErrorDetails(error)}`,
            { cause: error }
        )
    }
}
