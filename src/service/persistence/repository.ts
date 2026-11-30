import { importPresetData } from './preset_import.ts'
import type { Context } from 'cordis'
import type {
    AgenticMemorySnapshotItem,
    LivingMemoryPresetExport,
    LivingMemoryPresetExportV6,
    MemoryEntryRecord,
    MemoryJobKind,
    MemoryJobRecord,
    MemoryMutationInput,
    MemoryScope,
    MemorySnapshotRecord,
    SnapshotScope,
    MemorySourceMessage,
    MemoryUpdatePatch,
    MemorySpeaker,
    PresetSpeakerInput,
    PresetSpeakerRecord,
    UserProfileInput,
    UserProfileRecord
} from '../../contracts/memory.ts'
import type { MemoryIndexSourceRecord } from '../../contracts/vector_index.ts'
import type {
    AttributedMemoryItem,
    JobRepository,
    RecallRepository,
    SnapshotRepository,
    UserProfileMemoryRepository,
    UserProfileRepository
} from '../../contracts/workflows.ts'
import { withSourceLabels } from '../memory/conversation_sources.ts'
import { LivingMemoryEntryRepository } from './entries.ts'
import { LivingMemoryJobRepository } from './jobs.ts'
import { LivingMemorySnapshotRepository } from './snapshots.ts'
import { defineLivingMemoryTables } from './tables.ts'
import { LivingMemoryUserProfileRepository } from './user_profiles.ts'
import {
    type PresetPersonaWriteInput,
    LivingMemoryPresetPersonaRepository
} from './preset_personas.ts'
import {
    reconcilePresetSpeaker,
    resolvePresetSpeakerIdentity
} from './speaker_reconciliation.ts'
import type { LivingMemoryTransaction } from './types.ts'
import { SerialTaskQueue } from '../shared/serial_task_queue.ts'

const TRANSACTION_QUEUE_KEY = 'living-memory-transaction'

export class LivingMemoryRepository
    implements
        RecallRepository,
        SnapshotRepository,
        JobRepository,
        UserProfileMemoryRepository,
        UserProfileRepository
{
    readonly entries: LivingMemoryEntryRepository
    private readonly jobs: LivingMemoryJobRepository
    private readonly snapshots: LivingMemorySnapshotRepository
    private readonly userProfiles: LivingMemoryUserProfileRepository
    private readonly presetPersonas: LivingMemoryPresetPersonaRepository
    private readonly transactions = new SerialTaskQueue()

    constructor(private readonly ctx: Context) {
        this.entries = new LivingMemoryEntryRepository(ctx, (callback) =>
            this.runTransaction(callback)
        )
        this.jobs = new LivingMemoryJobRepository(ctx)
        this.snapshots = new LivingMemorySnapshotRepository(ctx)
        this.userProfiles = new LivingMemoryUserProfileRepository(
            ctx,
            (callback) => this.runTransaction(callback)
        )
        this.presetPersonas = new LivingMemoryPresetPersonaRepository(ctx)
    }

    /** 驱动就绪后才有 `database` 服务；仓储实例只在驱动加载后创建。 */
    private get database() {
        return this.ctx.get('database')!
    }

    getPresetPersona(presetId: string) {
        return this.presetPersonas.getPresetPersona(presetId)
    }

    listPresetPersonas() {
        return this.presetPersonas.listPresetPersonas()
    }

    upsertPresetPersona(input: PresetPersonaWriteInput) {
        return this.changed(this.presetPersonas.upsertPresetPersona(input))
    }

    deletePresetPersona(presetId: string) {
        return this.changed(this.presetPersonas.deletePresetPersona(presetId))
    }

    defineTables() {
        defineLivingMemoryTables(this.ctx)
    }

    /**
     * 运行期仓储事务的入口。单连接数据库无法并发开启事务，因此这些事务共用一条
     * 串行链；这是驱动限制的变通，不是一致性机制本身——一致性来自事务边界，
     * 上层的预设级串行队列不得因此被移除。
     */
    private runTransaction<T>(
        callback: (database: LivingMemoryTransaction) => Promise<T>
    ) {
        return this.changed(this.transactions.run(TRANSACTION_QUEUE_KEY, () => this.database.transact(callback)))
    }

    private async changed<T>(write: Promise<T>) {
        const result = await write
        this.ctx.emit('livingmemory/change')
        return result
    }

    withSourceLabels<T extends Pick<MemoryEntryRecord, 'sourceConversationId'>>(entries: T[]) {
        return withSourceLabels(this.ctx, entries)
    }

    listEntriesByPreset(presetId: string): Promise<MemoryEntryRecord[]> {
        return this.entries.listEntriesByPreset(presetId)
    }

    listArchivedEntriesBefore(presetId: string, updatedBefore: Date) {
        return this.entries.listArchivedEntriesBefore(presetId, updatedBefore)
    }

    listDreamEntriesByPreset(presetId: string) {
        return this.entries.listDreamEntriesByPreset(presetId)
    }

    listActiveMemorySpeakerKeys(presetId: string): Promise<string[]> {
        return this.entries.listActiveMemorySpeakerKeys(presetId)
    }

    listActiveMemorySpeakerLinks(presetId: string, speakerKeys: string[]) {
        return this.entries.listActiveMemorySpeakerLinks(presetId, speakerKeys)
    }

    listEntryIndexSourcePage(
        afterId: string | null,
        limit: number
    ): Promise<MemoryIndexSourceRecord[]> {
        return this.entries.listEntryIndexSourcePage(afterId, limit)
    }

    listEntryIndexSourcePageByPreset(
        presetId: string,
        afterId: string | null,
        limit: number
    ): Promise<MemoryIndexSourceRecord[]> {
        return this.entries.listEntryIndexSourcePageByPreset(
            presetId,
            afterId,
            limit
        )
    }

    countEntriesByPreset(presetId: string): Promise<number> {
        return this.entries.countEntriesByPreset(presetId)
    }

    countEntries(): Promise<number> {
        return this.entries.countEntries()
    }

    listEntryPresetIds(): Promise<string[]> {
        return this.entries.listEntryPresetIds()
    }

    countActiveEntries(presetId: string): Promise<number> {
        return this.entries.countActiveEntries(presetId)
    }

    getEntryById(id: string): Promise<MemoryEntryRecord | undefined> {
        return this.entries.getEntryById(id)
    }

    async findMemoryIds(presetId: string, pattern: RegExp) {
        const rows = await this.database.get('living_memory_entry', { presetId, id: { $regex: pattern } }, ['id'])
        return rows.map(row => row.id)
    }

    getEntriesByPresetAndIds(
        presetId: string,
        ids: string[]
    ): Promise<MemoryEntryRecord[]> {
        return this.entries.getEntriesByPresetAndIds(presetId, ids)
    }

    async getEntriesWithSources(presetId: string, ids: string[]) {
        return this.withSourceLabels(await this.getEntriesByPresetAndIds(presetId, ids))
    }

    async listProfileMemories(presetId: string, profileId: string) {
        const [profile] = await this.database.get('living_memory_user_profile', { presetId, id: profileId }, ['sourceMemoryIds'])
        const ids = profile?.sourceMemoryIds ?? []
        const entries = await this.getEntriesWithSources(presetId, ids)
        const byId = new Map(entries.map(entry => [entry.id, entry]))
        return ids.map(id => byId.get(id)).filter(entry => entry !== undefined)
    }

    async getSearchEntriesByPresetAndIds(presetId: string, ids: string[]) {
        return this.withSourceLabels(await this.entries.getSearchEntriesByPresetAndIds(presetId, ids))
    }

    appendMemories(
        scope: MemoryScope,
        sourceOriginMessages: MemorySourceMessage[],
        extracted: AttributedMemoryItem[]
    ): Promise<MemoryEntryRecord[]> {
        return this.entries.appendMemories(
            scope,
            sourceOriginMessages,
            extracted
        )
    }

    createMemory(
        scope: MemoryScope,
        input: MemoryMutationInput,
        speakerKeys?: string[]
    ): Promise<MemoryEntryRecord> {
        return this.entries.createMemory(scope, input, speakerKeys)
    }

    updateMemory(id: string, patch: MemoryUpdatePatch) {
        return this.entries.updateMemory(id, patch)
    }

    archiveActiveEntries(presetId: string, ids: string[]) {
        return this.entries.archiveActiveEntries(presetId, ids)
    }

    splitMemory(
        presetId: string,
        sourceMemoryId: string,
        memories: AttributedMemoryItem[]
    ) {
        return this.entries.splitMemory(presetId, sourceMemoryId, memories)
    }

    mergeMemories(
        presetId: string,
        sourceMemoryIds: string[],
        memory: AttributedMemoryItem
    ) {
        return this.entries.mergeMemories(presetId, sourceMemoryIds, memory)
    }

    deleteEntries(presetId: string, ids: string[]) {
        return this.entries.deleteEntries(presetId, ids)
    }

    getLatestSnapshotByScope(
        scope: SnapshotScope
    ): Promise<MemorySnapshotRecord | undefined> {
        return this.snapshots.getLatestSnapshotByScope(scope)
    }

    listSnapshotsByPreset(presetId: string): Promise<MemorySnapshotRecord[]> {
        return this.snapshots.listSnapshotsByPreset(presetId)
    }

    upsertSnapshot(
        scope: SnapshotScope,
        query: string,
        items: AgenticMemorySnapshotItem[]
    ): Promise<void> {
        return this.changed(this.snapshots.upsertSnapshot(scope, query, items))
    }

    deleteSnapshot(
        snapshotId: string
    ): Promise<MemorySnapshotRecord | undefined> {
        return this.changed(this.snapshots.deleteSnapshot(snapshotId))
    }

    deleteSnapshotsByConversation(
        conversationId: string
    ): Promise<MemorySnapshotRecord[]> {
        return this.changed(this.snapshots.deleteSnapshotsByConversation(conversationId))
    }

    deleteSnapshotsByPreset(presetId: string) {
        return this.changed(this.snapshots.deleteSnapshotsByPreset(presetId))
    }

    createJob(
        scope: MemoryScope,
        kind: MemoryJobKind,
        input: string
    ): Promise<MemoryJobRecord> {
        return this.jobs.createJob(scope, kind, input)
    }

    createFailedJob(
        scope: MemoryScope,
        kind: MemoryJobKind,
        input: string,
        error: unknown,
        startedAt: Date
    ): Promise<MemoryJobRecord> {
        return this.jobs.createFailedJob(scope, kind, input, error, startedAt)
    }

    updateJob(id: string, patch: Partial<MemoryJobRecord>): Promise<void> {
        return this.jobs.updateJob(id, patch)
    }

    listJobsByPreset(presetId: string): Promise<MemoryJobRecord[]> {
        return this.jobs.listJobsByPreset(presetId)
    }

    watchJobs(listener: (job: MemoryJobRecord) => void): () => void {
        return this.jobs.watchJobs(listener)
    }

    markStaleRunningJobsAsFailed(
        options: { presetId?: string; kind?: MemoryJobKind } = {},
        reason?: string
    ): Promise<MemoryJobRecord[]> {
        return this.jobs.markStaleRunningJobsAsFailed(options, reason)
    }

    removeExpiredJobs(deadline: Date): Promise<void> {
        return this.jobs.removeExpiredJobs(deadline)
    }

    listPresetSpeakers(presetId: string): Promise<PresetSpeakerRecord[]> {
        return this.userProfiles.listPresetSpeakers(presetId)
    }

    upsertPresetSpeaker(input: PresetSpeakerInput): Promise<void> {
        return this.userProfiles.upsertPresetSpeaker(input)
    }

    registerMissingPresetSpeakers(
        presetId: string,
        speakers: MemorySpeaker[]
    ): Promise<void> {
        return this.userProfiles.registerMissingPresetSpeakers(
            presetId,
            speakers
        )
    }

    async reconcilePresetSpeaker(input: PresetSpeakerInput): Promise<void> {
        const identity = resolvePresetSpeakerIdentity(input)
        if (identity == null) {
            return
        }
        await this.runTransaction((database) =>
            reconcilePresetSpeaker(database, identity)
        )
    }

    listUserProfilesByPreset(presetId: string): Promise<UserProfileRecord[]> {
        return this.userProfiles.listUserProfilesByPreset(presetId)
    }

    listUserProfilesBySpeakerKeys(
        presetId: string,
        speakerKeys: string[]
    ): Promise<UserProfileRecord[]> {
        return this.userProfiles.listUserProfilesBySpeakerKeys(
            presetId,
            speakerKeys
        )
    }

    replaceUserProfile(
        presetId: string,
        profile: UserProfileInput
    ): Promise<void> {
        return this.userProfiles.replaceUserProfile(presetId, profile)
    }

    updateUserProfileContent(
        profileId: string,
        content: string
    ): Promise<void> {
        return this.changed(this.userProfiles.updateUserProfileContent(profileId, content))
    }

    markUserProfileReviewed(
        profileId: string,
        sourceMemoryIds: string[]
    ): Promise<void> {
        return this.changed(this.userProfiles.markUserProfileReviewed(
            profileId,
            sourceMemoryIds
        ))
    }

    deleteUserProfile(profileId: string): Promise<void> {
        return this.changed(this.userProfiles.deleteUserProfile(profileId))
    }

    async clearAllByPreset(presetId: string) {
        await this.runTransaction(async (database) => {
            await database.remove('living_memory_preset_persona', { presetId })
            await database.remove('living_memory_entry', { presetId })
            await database.remove('living_memory_entry_speaker', { presetId })
            await database.remove('living_memory_snapshot', { presetId })
            await database.remove('living_memory_job', { presetId })
            await database.remove('living_memory_user_profile', { presetId })
            await database.remove('living_memory_preset_speaker', { presetId })
        })
    }

    async exportPresetData(
        presetId: string
    ): Promise<LivingMemoryPresetExportV6> {
        const [entries, userProfiles, presetSpeakers] = await Promise.all([
            this.entries.listEntriesByPreset(presetId),
            this.userProfiles.listUserProfilesByPreset(presetId),
            this.userProfiles.listPresetSpeakers(presetId)
        ])

        return {
            version: 6,
            exportedAt: new Date().toISOString(),
            sourcePresetId: presetId,
            entries: entries.map((entry) => ({
                id: entry.id,
                speakerKeys: [...entry.speakerKeys],
                type: entry.type,
                status: entry.status,
                content: entry.content,
                keywords: [...entry.keywords],
                summary: entry.summary,
                sentiment: entry.sentiment,
                importance: entry.importance,
                sourceConversationId: entry.sourceConversationId,
                sourceOrigins: entry.sourceOrigins,
                createdAt: entry.createdAt.toISOString(),
                updatedAt: entry.updatedAt.toISOString()
            })),
            userProfiles: userProfiles.map((profile) => ({
                id: profile.id,
                speakerKey: profile.speakerKey,
                speakerLabel: profile.speakerLabel,
                content: profile.content,
                sourceMemoryIds: [...profile.sourceMemoryIds],
                createdAt: profile.createdAt.toISOString(),
                updatedAt: profile.updatedAt.toISOString()
            })),
            presetSpeakers: presetSpeakers.map((speaker) => ({
                speakerKey: speaker.speakerKey,
                speakerLabel: speaker.speakerLabel,
                speakerAliases: [...speaker.speakerAliases],
                speakerId: speaker.speakerId,
                platform: speaker.platform,
                createdAt: speaker.createdAt.toISOString(),
                updatedAt: speaker.updatedAt.toISOString()
            }))
        }
    }

    importPresetData(targetPresetId: string, data: LivingMemoryPresetExport) {
        return importPresetData(this.ctx, callback => this.runTransaction(callback), targetPresetId, data)
    }

    async listDistinctPresetIds(): Promise<string[]> {
        const tables = [
            'living_memory_entry', 'living_memory_snapshot', 'living_memory_user_profile',
            'living_memory_preset_speaker', 'living_memory_preset_persona'
        ] as const
        const rows = await Promise.all([
            ...tables.map(table => this.database.select(table).groupBy('presetId').execute(['presetId'])),
            this.database.select('living_memory_job', { kind: { $ne: 'index' } }).groupBy('presetId').execute(['presetId'])
        ])
        return [...new Set(rows.flat().map(row => row.presetId).filter(Boolean))]
    }
}
