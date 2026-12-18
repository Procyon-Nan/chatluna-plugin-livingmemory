import type { LivingMemoryRepository } from './repository.ts'
import type { LivingMemoryMutationService } from '../app/mutation_service.ts'
import type IdentityService from '@chatluna/identity'
import type { Context } from 'cordis'
import { randomUUID } from 'node:crypto'
import type { PresetSpeakerRecord, SpeakerAccount, UserProfileRecord } from '../../contracts/memory.ts'
import { createSpeakerKey, normalizeSpeakerKeys } from '../memory/speaker_identity.ts'
import { createActiveMemorySpeakerRows, createPresetSpeakerId } from './normalizers.ts'
import type { LivingMemoryTransaction } from './types.ts'

type Bindings = Pick<IdentityService, 'uidOf' | 'accountsByUidOf'>
type Source = { person: PresetSpeakerRecord; profile: UserProfileRecord | undefined; imported: boolean }
type Group = { accounts: SpeakerAccount[]; sources: Set<Source> }
export interface Roster {
    people: PresetSpeakerRecord[]
    profiles: UserProfileRecord[]
}

export const accountKey = (account: SpeakerAccount) => createSpeakerKey(account.platform, account.speakerId)

export function boundAccounts(bindings: Bindings | undefined, account: SpeakerAccount) {
    if (!bindings) return
    const uid = bindings.uidOf(account.platform, account.speakerId)
    if (uid === undefined) return
    return bindings.accountsByUidOf(uid).map(({ platform, user }) => ({
        platform, speakerId: user, nickname: ''
    }))
}

function sources({ people, profiles }: Roster, imported: boolean): Source[] {
    const byKey = new Map(profiles.map(profile => [profile.speakerKey, profile]))
    return people.map(person => ({ person, profile: byKey.get(person.speakerKey), imported }))
}

// 每个来源可进入多个组（解绑），每个组也可接收多个来源（绑定或导入）。
function groupSources(local: Roster, bindings?: Bindings, incoming?: Roster) {
    const byAccount = new Map<string, Group>()
    const groups: Group[] = []
    const all = sources(local, false)
    if (incoming) all.push(...sources(incoming, true))
    const known = new Map<string, SpeakerAccount>()
    for (const { person } of all) {
        for (const account of person.accounts) {
            const key = accountKey(account)
            if (!known.get(key)?.nickname) known.set(key, account)
        }
    }
    for (const source of all) {
        const { accounts } = source.person
        const unbound = accounts.filter(a => !byAccount.has(accountKey(a)) &&
            bindings?.uidOf(a.platform, a.speakerId) === undefined)
        for (const account of accounts) {
            let group = byAccount.get(accountKey(account))
            if (!group) {
                const members = boundAccounts(bindings, account) ?? unbound
                group = { accounts: members.map(a => known.get(accountKey(a)) ?? a), sources: new Set() }
                groups.push(group)
                for (const member of members) byAccount.set(accountKey(member), group)
            }
            group.sources.add(source)
        }
    }
    return groups
}

function sameAccounts(left: SpeakerAccount[], right: SpeakerAccount[]) {
    return left.length === right.length && left.every((a, i) => accountKey(a) === accountKey(right[i]))
}

function mergeProfiles(members: Source[], now: Date) {
    const base = members.find(source => source.profile)?.profile
    if (!base) return
    if (members.every(({ profile }) => !profile || profile.content === base.content)) return base

    // 旧版合并失败时也使用同一来源标题。重复导入时按整段正文去重，保留首次出现的来源。
    const sections = new Map<string, string>()
    for (const { person, profile } of members) {
        if (!profile) continue
        const accounts = person.accounts.map(a => a.platform + '/' + a.speakerId).join('、')
        const header = '【' + person.speakerLabel + ' · ' + accounts + '】\n'
        for (const section of profile.content.split(/\n\n(?=【[^\n]+ · [^\n]+\/[^\n]+】\n)/)) {
            const body = section.replace(/^【[^\n]+ · [^\n]+\/[^\n]+】\n/, '')
            if (!sections.has(body)) sections.set(body, body === section ? header + section : section)
        }
    }
    const content = [...sections.values()].join('\n\n')
    return content === base.content ? base : { ...base, content, updatedAt: now }
}

export function planIdentities(local: Roster, bindings?: Bindings, incoming?: Roster) {
    const groups = groupSources(local, bindings, incoming)
    const people: PresetSpeakerRecord[] = []
    const profiles: UserProfileRecord[] = []
    const existingKeys = new Set(local.people.map(person => person.speakerKey))
    const profileIds = new Set<string>()
    const replacements = new Map<string, string[]>()
    const imports = new Map<string, string[]>()
    const now = new Date()
    for (const { accounts, sources } of groups) {
        const members = [...sources]
        const first = members[0]
        if (members.length === 1 && !first.imported && sameAccounts(first.person.accounts, accounts)) continue
        const primary = accountKey(accounts[0])
        const priority = (source: Source) => Number(source.person.accounts.some(a => accountKey(a) === primary))
        members.sort((a, b) => Number(a.imported) - Number(b.imported) || priority(b) - priority(a)
            || +a.person.createdAt - +b.person.createdAt || a.person.id.localeCompare(b.person.id))
        const owner = members[0]
        const { presetId } = owner.person
        const retainsPrimary = accounts.some(a => accountKey(a) === accountKey(owner.person.accounts[0]))
        const speakerLabel = retainsPrimary ? owner.person.speakerLabel : accounts[0].nickname || accounts[0].speakerId
        let speakerKey = owner.person.speakerKey
        if (!retainsPrimary || (owner.imported && existingKeys.has(speakerKey))) {
            speakerKey = randomUUID()
        }
        for (const source of members) {
            const mapping = source.imported ? imports : replacements
            const key = source.person.speakerKey
            const list = mapping.get(key) ?? []
            list.push(speakerKey)
            mapping.set(key, list)
        }
        people.push({
            presetId, id: createPresetSpeakerId(presetId, speakerKey), speakerKey, speakerLabel, accounts,
            createdAt: owner.person.createdAt, updatedAt: now
        })
        const base = mergeProfiles(members, now)
        if (!base) continue
        const id = !retainsPrimary || profileIds.has(base.id) ? randomUUID() : base.id
        profileIds.add(id)
        profiles.push({ ...base, id, speakerKey, speakerLabel })
    }
    return { people, profiles, replacements, imports }
}

export async function applyIdentities(db: LivingMemoryTransaction, presetId: string, plan: ReturnType<typeof planIdentities>) {
    const { replacements, profiles, people } = plan
    const changed = new Map([...replacements].filter(([key, list]) => list.length !== 1 || list[0] !== key))
    if (changed.size) {
        const entries = await db.get('living_memory_entry', { presetId }, ['id', 'presetId', 'speakerKeys', 'status'])
        const affected = entries.filter(entry => entry.speakerKeys.some(key => changed.has(key)))
        for (let i = 0; i < affected.length; i += 100) {
            const batch = affected.slice(i, i + 100)
            for (const entry of batch) {
                entry.speakerKeys = normalizeSpeakerKeys(entry.speakerKeys.flatMap(key => changed.get(key) ?? key))
                await db.set('living_memory_entry', { id: entry.id }, { speakerKeys: entry.speakerKeys })
            }
            await db.remove('living_memory_entry_speaker', { presetId, memoryId: { $in: batch.map(entry => entry.id) } })
            const links = batch.flatMap(createActiveMemorySpeakerRows)
            for (let j = 0; j < links.length; j += 100) {
                await db.upsert('living_memory_entry_speaker', links.slice(j, j + 100))
            }
        }
    }
    const remove = [...replacements.keys()]
    for (let i = 0; i < remove.length; i += 100) {
        const query = { presetId, speakerKey: { $in: remove.slice(i, i + 100) } }
        await db.remove('living_memory_preset_speaker', query)
        await db.remove('living_memory_user_profile', query)
    }
    for (let i = 0; i < people.length; i += 100) {
        await db.upsert('living_memory_preset_speaker', people.slice(i, i + 100))
    }
    for (let i = 0; i < profiles.length; i += 100) {
        await db.upsert('living_memory_user_profile', profiles.slice(i, i + 100))
    }
}

function needsSync(bindings: Bindings, index: Map<string, PresetSpeakerRecord>) {
    for (const person of new Set(index.values())) {
        for (const account of person.accounts) {
            const members = boundAccounts(bindings, account)
            if (members) {
                if (!sameAccounts(person.accounts, members)) return true
                break
            }
        }
    }
    return false
}

export function registerIdentity(ctx: Context, repository: LivingMemoryRepository,
    mutations: Pick<LivingMemoryMutationService, 'runPresetMutation'>) {
    return ctx.inject(['chatluna_identity'], async sub => {
        const service = sub.chatluna_identity
        if (!service.available) return
        const roster = repository.userProfiles
        let stopped = false
        let pending = false
        let running: Promise<void> | undefined
        sub.effect(() => () => {
            stopped = true
            roster.bindings = undefined
            return running
        })
        await service.refresh()
        if (stopped) return
        roster.bindings = service
        const drain = async () => {
            while (pending) {
                pending = false
                const presets = await sub.get('database')!.select('living_memory_preset_speaker')
                    .groupBy('presetId').execute(['presetId'])
                for (const { presetId } of presets) {
                    if (stopped) return
                    try {
                        const index = await roster.byAccount(presetId)
                        if (needsSync(service, index)) {
                            await mutations.runPresetMutation(presetId, () => roster.sync(presetId))
                        }
                    } catch (error) {
                        sub.logger.error('同步预设 %s 的身份绑定失败 %o', presetId, error)
                    }
                }
            }
        }
        const sync = () => {
            pending = true
            running ??= drain().finally(() => { running = undefined })
            return running
        }
        sub.on('chatluna/identity-change', sync)
        await sync()
    })
}
