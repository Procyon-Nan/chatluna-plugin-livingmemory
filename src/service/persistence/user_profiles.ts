import { MemoryInputError } from '../memory/errors.ts'
import { formatXmlBlock } from '../prompts/prompt_format.ts'
import type IdentityService from '@chatluna/identity'
import { SerialTaskQueue } from '../shared/serial_task_queue.ts'
import { accountKey, applyIdentities, boundAccounts, planIdentities, type Roster } from './identity.ts'
import { createSpeakerKey } from '../memory/speaker_identity.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type {
    MemorySpeaker,
    TurnSpeaker,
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

function indexAccounts(people: PresetSpeakerRecord[]) {
    const index = new Map<string, PresetSpeakerRecord>()
    for (const person of people) {
        for (const account of person.accounts) {
            index.set(createSpeakerKey(account.platform, account.speakerId), person)
        }
    }
    return index
}

export class LivingMemoryUserProfileRepository implements UserProfileRepository {
    constructor(
        private readonly ctx: Context,
        private readonly transact: LivingMemoryTransact,
        private readonly model: string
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
            .sort((left, right) =>
                left.speakerLabel.localeCompare(right.speakerLabel)
            )
    }

    readonly queue = new SerialTaskQueue()
    bindings: IdentityService | undefined

    async plan(presetId: string, incoming?: Roster) {
        const people = await this.listPresetSpeakers(presetId)
        const profiles = await this.listUserProfilesByPreset(presetId)
        return planIdentities(this.ctx, this.model, { people, profiles }, this.bindings, incoming)
    }

    sync(presetId: string) {
        return this.queue.run(presetId, async () => {
            const plan = await this.plan(presetId)
            if (!plan.people.length) return
            await this.transact(db => applyIdentities(db, presetId, plan))
            this.invalidate(presetId)
        })
    }

    private readonly rosters = new Map<string, Promise<Map<string, PresetSpeakerRecord>>>()

    invalidate(presetId: string) {
        this.rosters.delete(presetId)
    }

    byAccount(presetId: string) {
        const cached = this.rosters.get(presetId)
        if (cached) return cached
        const loading = this.listPresetSpeakers(presetId).then(indexAccounts)
        this.rosters.set(presetId, loading)
        void loading.catch(() => this.invalidate(presetId))
        return loading
    }

    async resolveTurn(presetId: string, speakers: Map<string, TurnSpeaker>) {
        const people = await this.byAccount(presetId)
        const keys = new Set<string>()
        const labels: string[] = []
        for (const [key, { name, userId }] of speakers) {
            const person = people.get(key)
            if (!person) continue
            keys.add(person.speakerKey)
            if (name !== person.speakerLabel) {
                labels.push(JSON.stringify((name ?? '') + '#' + userId) + ' 是 ' + JSON.stringify(person.speakerLabel))
            }
        }
        const users = labels.length ? formatXmlBlock('users', labels.join('\n')).join('\n') : ''
        return { keys: [...keys], users }
    }

    rename(presetId: string, speakerKey: string, name: string) {
        const speakerLabel = name.trim()
        if (!speakerLabel || speakerLabel.length > 255 || /[\r\n]/.test(speakerLabel)) {
            throw new MemoryInputError('人物名称须为 1 至 255 个字符的单行文本。')
        }
        return this.queue.run(presetId, async () => {
            const query = { presetId, speakerKey }
            await this.transact(async db => {
                const [person] = await db.get('living_memory_preset_speaker', query)
                if (!person) throw new MemoryInputError('该人物已不存在，请刷新名册。')
                await db.set('living_memory_preset_speaker', query, { speakerLabel, updatedAt: new Date() })
                await db.set('living_memory_user_profile', query, { speakerLabel })
            })
            this.invalidate(presetId)
        })
    }

    async registerSpeakers(presetId: string, speakers: MemorySpeaker[]) {
        if (!speakers.length) return new Map<string, PresetSpeakerRecord>()
        let cached = await this.byAccount(presetId)
        // 绑定事件还在预设队列中时，避免给同组的新账号重复建档。
        const overlaps = speakers.some(({ platform, speakerId }) => {
            if (cached.has(createSpeakerKey(platform, speakerId))) return false
            const members = boundAccounts(this.bindings, { platform, speakerId, nickname: '' })
            return members?.some(member => cached.has(accountKey(member)))
        })
        if (overlaps) {
            await this.sync(presetId)
            cached = await this.byAccount(presetId)
        }
        const unchanged = speakers.every(speaker => {
            const person = cached.get(createSpeakerKey(speaker.platform, speaker.speakerId))
            const account = person?.accounts.find(a => a.platform === speaker.platform && a.speakerId === speaker.speakerId)
            return account?.nickname === (speaker.nickname ?? speaker.speakerLabel)
        })
        if (unchanged) return cached
        const index = await this.transact(async database => {
            const rows = await database.get('living_memory_preset_speaker', { presetId })
            const current = indexAccounts(rows.map(normalizePresetSpeakerRecord))
            const changes = new Set<PresetSpeakerRecord>()
            const now = new Date()
            for (const speaker of speakers) {
                const { platform, speakerId, speakerKey } = speaker
                const nickname = speaker.nickname ?? speaker.speakerLabel
                const key = createSpeakerKey(platform, speakerId)
                const previous = current.get(key)
                if (previous) {
                    const account = previous.accounts.find(a => a.platform === platform && a.speakerId === speakerId)!
                    if (account.nickname === nickname) continue
                    account.nickname = nickname
                    previous.updatedAt = now
                    changes.add(previous)
                    continue
                }
                const account = { platform, speakerId, nickname }
                const members = boundAccounts(this.bindings, account) ?? [account]
                const accounts = members.map(member => accountKey(member) === key ? account : member)
                const primary = accounts[0]
                const first = speakers.find(a => a.platform === primary.platform && a.speakerId === primary.speakerId)
                const person = {
                    id: createPresetSpeakerId(presetId, speakerKey), presetId, speakerKey,
                    speakerLabel: first?.nickname ?? first?.speakerLabel ?? nickname, accounts,
                    createdAt: now, updatedAt: now
                }
                for (const member of accounts) current.set(accountKey(member), person)
                changes.add(person)
            }
            if (changes.size) await database.upsert('living_memory_preset_speaker', [...changes])
            return current
        })
        this.rosters.set(presetId, Promise.resolve(index))
        return index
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
        return this.editProfile(profileId, () => this.database.set(
            'living_memory_user_profile', { id: profileId }, { content, updatedAt: new Date() }
        ))
    }

    async deleteUserProfile(profileId: string) {
        return this.editProfile(profileId, () => this.database.remove('living_memory_user_profile', { id: profileId }))
    }

    private async editProfile(profileId: string, write: () => Promise<unknown>) {
        const [profile] = await this.database.get('living_memory_user_profile', { id: profileId }, ['presetId'])
        if (profile) await this.queue.run(profile.presetId, async () => { await write() })
    }
}
