import type { Context } from 'cordis'
import type { LivingMemoryPresetExport, LivingMemoryPresetExportEntry, LivingMemoryPresetImportSummary } from '../../contracts/memory.ts'
import type { LivingMemoryTransact } from './types.ts'
import { isPresetExportEnvelope, memoryEntryTypes, memoryEntryStatuses } from '../../contracts/memory.ts'
import { resolveImportedSources } from './source_migration.ts'
import {
    createActiveMemorySpeakerRows,
    createPresetImportId,
    createPresetSpeakerId
} from './normalizers.ts'
import { createSyntheticSpeakerLabel } from '../memory/speaker_identity.ts'
import { normalizeMemorySourceOrigins } from '../memory/origins/source_origins.ts'

const PRESET_IMPORT_BATCH_SIZE = 100

const runPresetImportBatches = async <T>(
    stage: string,
    records: readonly T[],
    applyBatch: (batch: T[]) => Promise<unknown>
) => {
    const totalBatches = Math.ceil(records.length / PRESET_IMPORT_BATCH_SIZE)

    for (
        let offset = 0;
        offset < records.length;
        offset += PRESET_IMPORT_BATCH_SIZE
    ) {
        const batch = records.slice(offset, offset + PRESET_IMPORT_BATCH_SIZE)
        const batchNumber = Math.floor(offset / PRESET_IMPORT_BATCH_SIZE) + 1

        try {
            await applyBatch(batch)
        } catch (error) {
            const detail =
                error instanceof Error ? error.message : String(error)
            throw new Error(
                `preset import failed during ${stage} batch ` +
                    `${batchNumber}/${totalBatches} ` +
                    `(records ${offset + 1}-${offset + batch.length}): ${detail}`,
                { cause: error }
            )
        }
    }
}

function validateImport(data: LivingMemoryPresetExport) {
    if (!isPresetExportEnvelope(data)) throw new Error('不支持的记忆导入文件格式。')
    const validId = (id: unknown) => typeof id === 'string' && id.trim().length > 0
    const strings = (items: unknown) => Array.isArray(items) && items.every(item => typeof item === 'string')
    const dated = (row: { createdAt: string; updatedAt: string }) =>
        typeof row.createdAt === 'string' && Number.isFinite(Date.parse(row.createdAt)) &&
        typeof row.updatedAt === 'string' && Number.isFinite(Date.parse(row.updatedAt))
    for (const row of data.entries) {
        if (!row || !validId(row.id) || !dated(row) || !memoryEntryTypes.includes(row.type) ||
            !memoryEntryStatuses.includes(row.status) || typeof row.content !== 'string' ||
            !strings(row.keywords) || (row.sourceConversationId != null && typeof row.sourceConversationId !== 'string') ||
            (row.summary != null && typeof row.summary !== 'string') || (row.sentiment != null && typeof row.sentiment !== 'string') ||
            (row.importance != null && !Number.isFinite(row.importance)) ||
            (data.version >= 3 && !('speakerKeys' in row && strings(row.speakerKeys)))) {
            throw new Error('导入文件包含格式错误的记忆条目。')
        }
    }
    for (const row of data.userProfiles) {
        if (!row || !validId(row.id) || !validId(row.speakerKey) || !validId(row.speakerLabel) || !dated(row) ||
            typeof row.content !== 'string' || !strings(row.sourceMemoryIds)) throw new Error('导入文件包含格式错误的用户画像。')
    }
    for (const row of data.presetSpeakers) {
        if (!row || !validId(row.speakerKey) || !validId(row.speakerLabel) || !dated(row) ||
            (row.speakerId != null && typeof row.speakerId !== 'string') || (row.platform != null && typeof row.platform !== 'string') ||
            (row.speakerAliases != null && !strings(row.speakerAliases))) throw new Error('导入文件包含格式错误的发言人。')
    }
}

export async function importPresetData(
    ctx: Context,
    transact: LivingMemoryTransact,
    targetPresetId: string,
    data: LivingMemoryPresetExport
): Promise<LivingMemoryPresetImportSummary> {
    validateImport(data)
    const sources = await resolveImportedSources(ctx, data.entries.map(entry => entry.sourceConversationId))
    const rows = buildPresetImportRows(targetPresetId, data, sources)

    await transact(async (database) => {
        const checkOwnership = async (
            table: 'living_memory_entry' | 'living_memory_user_profile',
            batch: readonly { id: string }[]
        ) => {
            const [foreign] = await database.get(table, {
                id: { $in: batch.map(row => row.id) }, presetId: { $ne: targetPresetId }
            }, ['id'])
            if (foreign) throw new Error(`导入 ID 已属于其他预设：${foreign.id}`)
        }
        await runPresetImportBatches(
            'entries',
            rows.entryRows,
            async (batch) => {
                await checkOwnership('living_memory_entry', batch)
                await database.upsert('living_memory_entry', batch)
            }
        )
        await runPresetImportBatches(
            'entry speaker cleanup',
            rows.entryRows,
            async (batch) => {
                await database.remove('living_memory_entry_speaker', {
                    presetId: targetPresetId,
                    memoryId: { $in: batch.map((entry) => entry.id) }
                })
            }
        )
        await runPresetImportBatches(
            'entry speakers',
            rows.entrySpeakerRows,
            async (batch) => {
                await database.upsert('living_memory_entry_speaker', batch)
            }
        )

        // 用户画像按 presetId + speakerKey 去重：导入前先删除目标预设下
        // 与导入数据 speakerKey 冲突的已有画像，使导入侧完全覆盖目标侧。
        await runPresetImportBatches(
            'user profile cleanup',
            rows.speakerKeys,
            async (batch) => {
                await database.remove('living_memory_user_profile', {
                    presetId: targetPresetId,
                    speakerKey: { $in: batch }
                })
            }
        )
        await runPresetImportBatches(
            'user profiles',
            rows.userProfileRows,
            async (batch) => {
                await checkOwnership('living_memory_user_profile', batch)
                await database.upsert('living_memory_user_profile', batch)
            }
        )
        // 旧导出中的活跃条目可能带有名册尚未收录的键，没有
        // 注册行，Dream 渲染会缺行。为既不在文件也不在库里的键合成注册行；
        // 库中既有行不覆盖——导入按整行 upsert，合成行会抹掉同键的完整身份。
        const knownSpeakerKeys = new Set([
            ...data.presetSpeakers.map((speaker) => speaker.speakerKey),
            ...(
                await database.get('living_memory_preset_speaker', {
                    presetId: targetPresetId
                })
            ).map((row) => row.speakerKey)
        ])
        const importedActiveKeys = new Set(
            rows.entrySpeakerRows.map((row) => row.speakerKey)
        )
        const synthesizedAt = new Date()
        const synthesizedRows = [...importedActiveKeys]
            .filter((speakerKey) => !knownSpeakerKeys.has(speakerKey))
            .map((speakerKey) => {
                const speakerLabel = createSyntheticSpeakerLabel(speakerKey)
                return {
                    id: createPresetSpeakerId(targetPresetId, speakerKey),
                    presetId: targetPresetId,
                    speakerKey,
                    speakerLabel,
                    speakerAliases: [speakerLabel],
                    speakerId: null,
                    platform: null,
                    createdAt: synthesizedAt,
                    updatedAt: synthesizedAt
                }
            })
        await runPresetImportBatches(
            'preset speakers',
            [...rows.presetSpeakerRows, ...synthesizedRows],
            async (batch) => {
                await database.upsert('living_memory_preset_speaker', batch)
            }
        )
    })

    return {
        entries: data.entries.length,
        userProfiles: data.userProfiles.length,
        presetSpeakers: data.presetSpeakers.length
    }
}

function buildPresetImportRows(
    targetPresetId: string,
    data: LivingMemoryPresetExport,
    sources: ReadonlyMap<string | null, string | null>
) {
    const resolveImportId = (kind: 'entry' | 'user-profile', id: string) =>
        targetPresetId === data.sourcePresetId ? id : createPresetImportId(kind, targetPresetId, id)
    const resolveEntryImportId = (id: string) => resolveImportId('entry', id)
    const createEntryRow = (
        entry: LivingMemoryPresetExportEntry,
        speakerKeys: string[]
    ) => {
        return {
            id: resolveEntryImportId(entry.id),
            presetId: targetPresetId,
            speakerKeys,
            type: entry.type,
            status: entry.status,
            content: entry.content,
            keywords: entry.keywords,
            summary: entry.summary,
            sentiment: entry.sentiment,
            importance: entry.importance,
            sourceConversationId: sources.get(entry.sourceConversationId) ?? null,
            sourceOrigins: normalizeMemorySourceOrigins(entry.sourceOrigins),
            createdAt: new Date(entry.createdAt),
            updatedAt: new Date(entry.updatedAt)
        }
    }
    const entryRows = data.version === 1 || data.version === 2
        ? data.entries.map(entry => createEntryRow(entry, []))
        : data.entries.map(entry => createEntryRow(entry, entry.speakerKeys))
    const speakerKeys = [
        ...new Set(data.userProfiles.map((profile) => profile.speakerKey))
    ]
    const userProfileRows = data.userProfiles.map((profile) => ({
        id: resolveImportId('user-profile', profile.id),
        presetId: targetPresetId,
        speakerKey: profile.speakerKey,
        speakerLabel: profile.speakerLabel,
        content: profile.content,
        sourceMemoryIds: profile.sourceMemoryIds.map(resolveEntryImportId),
        createdAt: new Date(profile.createdAt),
        updatedAt: new Date(profile.updatedAt)
    }))
    const presetSpeakerRows = data.presetSpeakers.map((speaker) => ({
        id: createPresetSpeakerId(targetPresetId, speaker.speakerKey),
        presetId: targetPresetId,
        speakerKey: speaker.speakerKey,
        speakerLabel: speaker.speakerLabel,
        speakerAliases: speaker.speakerAliases ?? [speaker.speakerLabel],
        speakerId: speaker.speakerId,
        platform: speaker.platform ?? null,
        createdAt: new Date(speaker.createdAt),
        updatedAt: new Date(speaker.updatedAt)
    }))

    const entrySpeakerRows = entryRows.flatMap(
        createActiveMemorySpeakerRows
    )
    return {
        entryRows,
        entrySpeakerRows,
        speakerKeys,
        userProfileRows,
        presetSpeakerRows
    }
}
