import { createSpeakerKey, normalizeSpeakerAliasKey } from '../memory/speaker_identity.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type {
    MemorySpeaker,
    PresetSpeakerRecord,
    UserProfileInput,
    UserProfileRecord
} from '../../contracts/memory.ts'
import {
    createPresetSpeakerId,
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

    async registerSpeakers(presetId: string, speakers: MemorySpeaker[]) {
        if (!speakers.length) return
        await this.transact(async database => {
            const rows = await database.get('living_memory_preset_speaker', {
                presetId, speakerKey: { $in: speakers.map(speaker => speaker.speakerKey) }
            })
            const existing = new Map(rows.map(row => [row.speakerKey, normalizePresetSpeakerRecord(row)]))
            const changes: PresetSpeakerRecord[] = []
            const now = new Date()
            for (const speaker of speakers) {
                const platform = speaker.platform.trim()
                const speakerId = speaker.speakerId.trim()
                const speakerLabel = speaker.speakerLabel.trim()
                const { speakerKey } = speaker
                if (!platform || !speakerId || !speakerLabel ||
                    speakerKey !== createSpeakerKey(platform, speakerId)) {
                    throw new Error('发言人身份与关联键不匹配。')
                }
                const previous = existing.get(speakerKey)
                const aliases = new Map<string, string>()
                for (const label of [...(previous?.speakerAliases ?? []), ...(speaker.speakerAliases ?? []), speakerLabel]) {
                    aliases.set(normalizeSpeakerAliasKey(label), label)
                }
                const speakerAliases = [...aliases.values()]
                if (previous?.speakerLabel === speakerLabel && previous.speakerAliases.length === speakerAliases.length &&
                    previous.speakerAliases.every((label, index) => label === speakerAliases[index])) continue
                changes.push({
                    id: createPresetSpeakerId(presetId, speakerKey), presetId, speakerKey,
                    speakerLabel, speakerId, platform, speakerAliases,
                    createdAt: previous?.createdAt ?? now, updatedAt: now
                })
                if (previous && previous.speakerLabel !== speakerLabel) {
                    await database.set('living_memory_user_profile', { presetId, speakerKey }, { speakerLabel })
                }
            }
            if (changes.length) await database.upsert('living_memory_preset_speaker', changes)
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
