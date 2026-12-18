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
import { createSpeakerKey, normalizeSpeakerKeys } from '../memory/speaker_identity.ts'
import { stableIdentity } from './speaker_migration.ts'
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
            typeof row.content !== 'string') throw new Error('导入文件包含格式错误的用户画像。')
    }
    for (const row of data.presetSpeakers) {
        if (!row || !validId(row.speakerKey) || !validId(row.speakerLabel) || !dated(row) ||
            (row.speakerId != null && typeof row.speakerId !== 'string') || (row.platform != null && typeof row.platform !== 'string') ||
            (row.speakerAliases != null && !strings(row.speakerAliases))) throw new Error('导入文件包含格式错误的发言人。')
        if (data.version === 8 && (!Array.isArray(row.accounts) || !row.accounts.length ||
            row.accounts.some(account => !account || !validId(account.platform) ||
                !validId(account.speakerId) || typeof account.nickname !== 'string'))) {
            throw new Error('导入用户身份缺失或不匹配。')
        }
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
            const existing = await database.get(table, {
                id: { $in: batch.map(row => row.id) }
            }, ['id', 'presetId'])
            const foreign = existing.find(row => row.presetId !== targetPresetId)
            if (foreign) throw new Error(`导入 ID 已属于其他预设：${foreign.id}`)
            if (table === 'living_memory_user_profile' && existing.length) {
                throw new Error('画像 ID 已属于其他用户：' + existing[0].id)
            }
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
                // 同身份的旧画像已清理。其余同 ID 行均属于其他用户或预设。
                await checkOwnership('living_memory_user_profile', batch)
                await database.upsert('living_memory_user_profile', batch)
            }
        )
        await runPresetImportBatches(
            'preset speakers',
            rows.presetSpeakerRows,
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
    const createEntryRow = (
        entry: LivingMemoryPresetExportEntry,
        speakerKeys: string[]
    ) => {
        return {
            id: resolveImportId('entry', entry.id),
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
    const keys = new Map<string, string>()
    const identities = new Set<string>()
    const accountKeys = new Set<string>()
    const presetSpeakerRows = data.presetSpeakers.map(speaker => {
        const legacy = data.version < 8 ? stableIdentity(speaker) : undefined
        if (data.version < 8 && !legacy) throw new Error('导入用户身份缺失或不匹配：' + speaker.speakerKey)
        const speakerKey = legacy?.speakerKey ?? speaker.speakerKey.trim()
        const speakerLabel = speaker.speakerLabel.trim()
        const accounts = legacy
            ? [{ platform: legacy.platform, speakerId: legacy.speakerId, nickname: speakerLabel }]
            : speaker.accounts!.map(({ platform, speakerId, nickname }) => ({
                platform: platform.trim(), speakerId: speakerId.trim(), nickname: nickname.trim()
            }))
        if (keys.has(speaker.speakerKey) || identities.has(speakerKey)) {
            throw new Error('导入名册存在重复身份：' + speaker.speakerKey)
        }
        keys.set(speaker.speakerKey, speakerKey)
        identities.add(speakerKey)
        for (const account of accounts) {
            const key = createSpeakerKey(account.platform, account.speakerId)
            if (accountKeys.has(key)) throw new Error('导入名册存在重复账号：' + account.speakerId)
            accountKeys.add(key)
        }
        return {
            id: createPresetSpeakerId(targetPresetId, speakerKey),
            presetId: targetPresetId, speakerKey, speakerLabel, accounts,
            createdAt: new Date(speaker.createdAt), updatedAt: new Date(speaker.updatedAt)
        }
    })
    const resolveKey = (key: string) => {
        const resolved = keys.get(key)
        if (!resolved) throw new Error('导入文件缺少用户身份：' + key)
        return resolved
    }
    const entryRows = data.version === 1 || data.version === 2
        ? data.entries.map(entry => createEntryRow(entry, []))
        : data.entries.map(entry => createEntryRow(entry, normalizeSpeakerKeys(entry.speakerKeys.map(resolveKey))))
    const userProfileRows = data.userProfiles.map(profile => ({
        id: resolveImportId('user-profile', profile.id),
        presetId: targetPresetId,
        speakerKey: resolveKey(profile.speakerKey),
        speakerLabel: profile.speakerLabel,
        content: profile.content,
        createdAt: new Date(profile.createdAt),
        updatedAt: new Date(profile.updatedAt)
    }))
    const speakerKeys = userProfileRows.map(profile => profile.speakerKey)
    if (new Set(speakerKeys).size !== speakerKeys.length ||
        new Set(userProfileRows.map(profile => profile.id)).size !== userProfileRows.length) {
        throw new Error('导入文件存在重复的用户画像。')
    }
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
