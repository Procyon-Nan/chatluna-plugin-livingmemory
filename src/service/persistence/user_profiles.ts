import { reconcilePresetSpeaker } from './speaker_reconciliation.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type {
    MemorySpeaker,
    PresetSpeakerInput,
    PresetSpeakerRecord,
    UserProfileInput,
    UserProfileRecord
} from '../../contracts/memory.ts'
import {
    createPresetSpeakerId,
    normalizeOptionalString,
    normalizePresetSpeakerRecord,
    normalizeUserProfileRecord
} from './normalizers.ts'
import type { UserProfileRepository } from '../../contracts/workflows.ts'
import type { LivingMemoryTransact } from './types.ts'

/** 规范行排在最前：createdAt 最早者胜，同刻按 id 定序保证结果稳定。 */
const compareProfilesByCanonicalOrder = (
    left: UserProfileRecord,
    right: UserProfileRecord
) => +left.createdAt - +right.createdAt || left.id.localeCompare(right.id)

export class LivingMemoryUserProfileRepository implements UserProfileRepository {
    constructor(
        private readonly ctx: Context,
        private readonly transact: LivingMemoryTransact
    ) {}

    /** 驱动就绪后才有 `database` 服务；仓储实例只在驱动加载后创建。 */
    private get database() {
        return this.ctx.get('database')!
    }

    async listPresetSpeakers(presetId: string, speakerKeys?: string[]): Promise<PresetSpeakerRecord[]> {
        const speakers = await this.database.get(
            'living_memory_preset_speaker',
            speakerKeys ? { presetId, speakerKey: { $in: speakerKeys } } : { presetId }
        )

        return speakers
            .map(normalizePresetSpeakerRecord)
            .filter(
                (speaker) =>
                    speaker.speakerKey.length > 0 &&
                    speaker.speakerLabel.length > 0
            )
            .sort((left, right) =>
                left.speakerLabel.localeCompare(right.speakerLabel)
            )
    }

    async upsertPresetSpeaker(input: PresetSpeakerInput) {
        const presetId = input.presetId.trim()
        const speakerKey = input.speakerKey.trim()
        const speakerLabel = input.speakerLabel.trim()
        if (
            presetId.length === 0 ||
            speakerKey.length === 0 ||
            speakerLabel.length === 0
        ) {
            return
        }

        const now = new Date()
        const id = createPresetSpeakerId(presetId, speakerKey)
        const record = {
            presetId,
            speakerKey,
            speakerLabel,
            speakerAliases: [speakerLabel],
            speakerId: normalizeOptionalString(input.speakerId),
            platform: normalizeOptionalString(input.platform),
            updatedAt: now
        }
        await this.transact(async (database) => {
            const existing = (
                await database.get('living_memory_preset_speaker', { id })
            )[0]

            if (existing == null) {
                await database.create('living_memory_preset_speaker', {
                    ...record,
                    id,
                    createdAt: now
                })
                return
            }

            await database.set('living_memory_preset_speaker', { id }, record)
        })
    }

    /** 有平台身份的发言人更新名册；只有键和昵称时补齐缺行。 */
    async registerMissingPresetSpeakers(
        presetId: string,
        speakers: MemorySpeaker[]
    ) {
        const candidates = new Map<string, MemorySpeaker>()
        for (const speaker of speakers) {
            const speakerKey = speaker.speakerKey.trim()
            const speakerLabel = speaker.speakerLabel.trim()
            if (
                presetId.length > 0 &&
                speakerKey.length > 0 &&
                speakerLabel.length > 0 &&
                !candidates.has(speakerKey)
            ) {
                candidates.set(speakerKey, { ...speaker, speakerKey, speakerLabel })
            }
        }
        if (candidates.size === 0) {
            return
        }

        await this.transact(async (database) => {
            const existing = await database.get(
                'living_memory_preset_speaker',
                {
                    presetId,
                    speakerKey: { $in: [...candidates.keys()] }
                }
            )
            const byKey = new Map(existing.map(row => [row.speakerKey, row]))
            for (const speaker of candidates.values()) {
                const { speakerId, platform } = speaker
                if (!speakerId || !platform) continue
                const row = byKey.get(speaker.speakerKey)
                if (row?.speakerId !== speakerId || row.platform !== platform || row.speakerLabel !== speaker.speakerLabel ||
                    speaker.speakerAliases?.some(alias => !row.speakerAliases?.includes(alias))) {
                    await reconcilePresetSpeaker(database, { ...speaker, presetId, speakerId, platform })
                }
            }
            const missing = [...candidates]
                .filter(([key, speaker]) => !byKey.has(key) && !(speaker.speakerId && speaker.platform))
                .map(([speakerKey, { speakerLabel }]) => ({
                    id: createPresetSpeakerId(presetId, speakerKey),
                    presetId,
                    speakerKey,
                    speakerLabel,
                    speakerAliases: [speakerLabel],
                    speakerId: null,
                    platform: null,
                    createdAt: new Date(),
                    updatedAt: new Date()
                }))
            if (missing.length > 0) {
                await database.upsert('living_memory_preset_speaker', missing)
            }
        })
    }

    async listUserProfilesByPreset(
        presetId: string
    ): Promise<UserProfileRecord[]> {
        const profiles = await this.database.get(
            'living_memory_user_profile',
            { presetId }
        )

        return profiles
            .map(normalizeUserProfileRecord)
            .sort((left, right) =>
                left.speakerLabel.localeCompare(right.speakerLabel)
            )
    }

    async listUserProfilesBySpeakerKeys(
        presetId: string,
        speakerKeys: string[]
    ): Promise<UserProfileRecord[]> {
        const keys = [...new Set(speakerKeys.map(key => key.trim()).filter(Boolean))]
        if (keys.length === 0) {
            return []
        }

        const profiles = await this.database.get(
            'living_memory_user_profile',
            {
                presetId,
                speakerKey: {
                    $in: keys
                }
            }
        )

        const bySpeaker = new Map<string, UserProfileRecord>()
        for (const row of profiles) {
            const profile = normalizeUserProfileRecord(row)
            const current = bySpeaker.get(profile.speakerKey)
            if (!current || compareProfilesByCanonicalOrder(profile, current) < 0) {
                bySpeaker.set(profile.speakerKey, profile)
            }
        }
        return keys.flatMap(key => bySpeaker.get(key) ?? [])
    }

    async replaceUserProfile(presetId: string, profile: UserProfileInput) {
        await this.transact(async (database) => {
            const existing = (
                await database.get('living_memory_user_profile', {
                    presetId,
                    speakerKey: profile.speakerKey
                })
            )
                .map(normalizeUserProfileRecord)
                .sort(compareProfilesByCanonicalOrder)
            const current = existing[0]
            const now = new Date()
            const record = {
                presetId,
                speakerKey: profile.speakerKey,
                speakerLabel: profile.speakerLabel,
                content: profile.content,
                sourceMemoryIds: profile.sourceMemoryIds,
                updatedAt: now
            }

            if (current == null) {
                await database.create('living_memory_user_profile', {
                    ...record,
                    id: randomUUID(),
                    createdAt: now
                })
                return
            }

            await database.set(
                'living_memory_user_profile',
                { id: current.id },
                record
            )

            const staleIds = existing.slice(1).map((stale) => stale.id)
            if (staleIds.length > 0) {
                await database.remove('living_memory_user_profile', {
                    id: {
                        $in: staleIds
                    }
                })
            }
        })
    }

    async updateUserProfileContent(profileId: string, content: string) {
        await this.database.set(
            'living_memory_user_profile',
            { id: profileId },
            { content, updatedAt: new Date() }
        )
    }

    /** 记下画像已按这组记忆审阅且无需改写：只刷新输入与时刻，正文不动。 */
    async markUserProfileReviewed(
        profileId: string,
        sourceMemoryIds: string[]
    ) {
        await this.database.set(
            'living_memory_user_profile',
            { id: profileId },
            { sourceMemoryIds, updatedAt: new Date() }
        )
    }

    async deleteUserProfile(profileId: string) {
        await this.database.remove('living_memory_user_profile', {
            id: profileId
        })
    }
}
