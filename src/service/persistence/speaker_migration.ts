import type { Context } from 'cordis'
import type { LivingMemoryPresetExportSpeaker } from '../../contracts/memory.ts'
import { createSpeakerKey, normalizeSpeakerKeys } from '../memory/speaker_identity.ts'
import { createActiveMemorySpeakerRows, createPresetSpeakerId } from './normalizers.ts'
import type { LivingMemoryTransaction } from './types.ts'

const BATCH_SIZE = 100

type Identity = Pick<LivingMemoryPresetExportSpeaker, 'platform' | 'speakerId' | 'speakerKey' | 'speakerLabel'>

// 历史昵称键只在原记录同时给出平台和 ID 时转换。已有哈希与身份冲突时禁止重定向。
export function stableIdentity(row: Identity) {
    const platform = row.platform?.trim()
    const speakerId = row.speakerId?.trim()
    const speakerLabel = row.speakerLabel.trim()
    if (!platform || !speakerId || !speakerLabel || !row.speakerKey.trim()) return
    const speakerKey = createSpeakerKey(platform, speakerId)
    if (/^[a-f0-9]{64}$/i.test(row.speakerKey.trim()) && speakerKey !== row.speakerKey) return
    return { platform, speakerId, speakerLabel, speakerKey }
}

async function migratePreset(db: LivingMemoryTransaction, presetId: string) {
    const speakers = await db.get('living_memory_preset_speaker', { presetId })
    const profiles = await db.get('living_memory_user_profile', { presetId })
    const entries = await db.get('living_memory_entry', { presetId }, ['id', 'presetId', 'status', 'speakerKeys'])
    const keys = new Map<string, string | undefined>()
    const canonical = new Map<string, (typeof speakers)[number]>()
    for (const row of speakers.sort((a, b) => +a.updatedAt - +b.updatedAt)) {
        const identity = stableIdentity(row)
        // 同一旧键的所有记录必须指向同一完整身份，否则不迁移该键的关联。
        const conflict = keys.has(row.speakerKey) && keys.get(row.speakerKey) !== identity?.speakerKey
        keys.set(row.speakerKey, conflict ? undefined : identity?.speakerKey)
        if (!identity) continue
        const key = identity.speakerKey
        const previous = canonical.get(key)
        const speakerAliases = [...new Set([
            ...(previous?.speakerAliases ?? []), ...(row.speakerAliases ?? []), identity.speakerLabel
        ])]
        canonical.set(key, {
            ...row, ...identity, id: createPresetSpeakerId(presetId, key), speakerAliases
        })
    }

    const changed = entries.filter(entry => entry.speakerKeys.some(key => keys.get(key) !== key))
    const needsMigration = speakers.some(row => keys.get(row.speakerKey) !== row.speakerKey ||
        canonical.get(row.speakerKey)?.id !== row.id) ||
        profiles.some(row => keys.get(row.speakerKey) !== row.speakerKey) || changed.length > 0
    if (!needsMigration) return false

    // 保留原始身份和关联，未确认的画像仅保存在备份中。备份与迁移同事务提交。
    const links = []
    for (let i = 0; i < changed.length; i += BATCH_SIZE) {
        const ids = changed.slice(i, i + BATCH_SIZE).map(entry => entry.id)
        const query = { presetId, memoryId: { $in: ids } }
        links.push(...await db.get('living_memory_entry_speaker', query))
        await db.remove('living_memory_entry_speaker', query)
    }
    await db.create('living_memory_identity_backup', {
        id: 'preset:' + presetId, data: JSON.stringify({ speakers, profiles, entries: changed, links })
    })
    await db.remove('living_memory_preset_speaker', { presetId })
    const users = [...canonical.values()]
    for (let i = 0; i < users.length; i += BATCH_SIZE) {
        await db.upsert('living_memory_preset_speaker', users.slice(i, i + BATCH_SIZE))
    }
    const seen = new Set<string>()
    for (const profile of profiles.sort((a, b) => +b.updatedAt - +a.updatedAt || a.id.localeCompare(b.id))) {
        const key = keys.get(profile.speakerKey)
        if (!key || seen.has(key)) {
            await db.remove('living_memory_user_profile', { id: profile.id })
            continue
        }
        seen.add(key)
        const speakerLabel = canonical.get(key)!.speakerLabel
        if (key !== profile.speakerKey || speakerLabel !== profile.speakerLabel) {
            await db.set('living_memory_user_profile', { id: profile.id }, { speakerKey: key, speakerLabel })
        }
    }
    for (const entry of changed) {
        entry.speakerKeys = normalizeSpeakerKeys(entry.speakerKeys.flatMap(key => keys.get(key) ?? []))
        await db.set('living_memory_entry', { id: entry.id }, { speakerKeys: entry.speakerKeys })
    }
    const rebuilt = changed.flatMap(createActiveMemorySpeakerRows)
    for (let i = 0; i < rebuilt.length; i += BATCH_SIZE) {
        await db.upsert('living_memory_entry_speaker', rebuilt.slice(i, i + BATCH_SIZE))
    }
    return true
}

async function migrateLegacyKeys(ctx: Context) {
    const database = ctx.get('database')!
    if ((await database.get('living_memory_identity_backup', { id: 'completed' })).length) return
    const tables = ['living_memory_preset_speaker', 'living_memory_user_profile', 'living_memory_entry'] as const
    const presets = new Set<string>()
    for (const table of tables) {
        const rows = await database.select(table).groupBy('presetId').execute(['presetId'])
        for (const row of rows) presets.add(row.presetId)
    }
    const migrated: string[] = []
    await database.transact(async db => {
        for (const presetId of presets) {
            if (await migratePreset(db, presetId)) migrated.push(presetId)
        }
        await db.create('living_memory_identity_backup', { id: 'completed', data: '[]' })
    })
    if (migrated.length) ctx.logger.warn('已迁移用户身份，原始记录保存在 living_memory_identity_backup，涉及预设 %o', migrated)
}

export async function migrateSpeakerIdentities(ctx: Context) {
    await migrateLegacyKeys(ctx)
    const database = ctx.get('database')!
    const rows = await database.get('living_memory_preset_speaker', { accounts: { $exists: false } })
    if (!rows.length) return
    await database.transact(async db => {
        for (const row of rows) {
            const { platform, speakerId, speakerLabel } = stableIdentity(row)!
            await db.set('living_memory_preset_speaker', { id: row.id }, {
                accounts: [{ platform, speakerId, nickname: speakerLabel }],
                platform: null, speakerId: null, speakerAliases: null
            })
        }
    })
}
