import { it } from 'node:test'
import assert from 'node:assert/strict'
import { migrateLegacySources } from '../src/service/persistence/source_migration.ts'
import { routeIdOf } from '@chatluna/satori'
import { testSpeaker, withLivingMemoryRepository } from './persistence-test-utils.ts'
import type {
    LivingMemoryPresetExport,
    LivingMemoryPresetExportEntry
} from '../src/contracts/memory.ts'

const createExportEntry = (
    id: string,
    index: number
): LivingMemoryPresetExportEntry => ({
    id,
    type: 'fact',
    status: 'active',
    content: `memory-${index}`,
    keywords: [`keyword-${index}`],
    summary: null,
    sentiment: null,
    importance: null,
    sourceConversationId: `conversation-${index}`,
    sourceOrigins: [],
    createdAt: '2026-08-06T00:00:00.000Z',
    updatedAt: '2026-08-06T00:00:00.000Z'
})

it('maps old and native conversation keys to actual target conversations and ignores file labels', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const route = (platform: string, id: string, direct = false) =>
            routeIdOf({ platform, selfId: 'bot', isDirect: direct, guildId: direct ? undefined : id,
                channelId: id, userId: direct ? id : 'speaker' })
        const qqGroup = route('onebot', '10000')
        const otherGroup = route('other', '10000')
        const dm = route('onebot', '20000', true)
        const personal = qqGroup + ':user:123'
        const custom = 'custom:' + 'a'.repeat(64)
        const uuid = '306c5f1e-1e16-46d5-8916-ba25392b39ac'
        const observedGuild = 'ab.1'
        const observedRoute = route('onebot', observedGuild)
        ctx.provide('chat_observer')
        ctx.set('chat_observer', {
            channelStats: () => [{ cid: `onebot:${observedGuild}`, routeId: observedRoute, conversationKey: custom }],
            channelOf: (key: string) => key === custom ? {
                routeId: observedRoute,
                identity: { platform: 'onebot', selfId: 'bot', isDirect: false, guildId: observedGuild }
            } : undefined
        } as never)
        await ctx.database.upsert('chatluna_conversations', [
            { key: qqGroup, peer: 'onebot:bot:guild:10000' },
            { key: otherGroup, peer: 'other:bot:guild:10000' },
            { key: dm, peer: 'onebot:bot:user:20000' },
            { key: personal, peer: 'onebot:bot:guild:10000' },
            { key: custom, peer: 'onebot:bot:guild:30000' }
        ])
        const samples: [string, string | null][] = [
            ['group:10000', null], ['onebot:guild:10000', qqGroup], ['private:20000', dm],
            ['group:30000', null], ['group:missing', null], [uuid, null],
            [qqGroup, qqGroup], [personal, personal], [custom, custom],
            [`group:${observedGuild}`, observedRoute], [observedRoute, observedRoute]
        ]
        const presetId = 'sources'
        const entries = samples.map(([sourceConversationId], i) => ({
            ...createExportEntry(String(i), i), sourceConversationId, speakerKeys: [],
            sourceLabel: '来源于「不可用于匹配的群」（群聊 ID：10000）的群聊'
        }))
        await repository.importPresetData(presetId, {
            version: 5, sourcePresetId: presetId, exportedAt: new Date().toISOString(),
            entries, presetSpeakers: [], userProfiles: []
        })
        const imported = await repository.listEntriesByPreset(presetId)
        for (const entry of imported) {
            assert.equal(entry.sourceConversationId, samples[Number(entry.id)][1])
        }
        const exported = await repository.exportPresetData(presetId)
        assert.equal(exported.version, 8)
        assert.ok(exported.entries.every(entry => !Object.hasOwn(entry, 'sourceLabel')))

        // 模拟旧版已导入的数据；启动升级只改确定的旧键，不碰原生会话。
        for (const entry of entries) await ctx.database.set('living_memory_entry', { id: entry.id }, {
            sourceConversationId: entry.sourceConversationId, sourceLabel: entry.sourceLabel
        })
        await migrateLegacySources(ctx)
        await migrateLegacySources(ctx)
        const indexSources = await repository.listEntryIndexSourcePageByPreset(presetId, null, samples.length)
        assert.equal(indexSources.length, samples.length)
        for (const source of indexSources) {
            assert.equal(source.sourceConversationId, samples[Number(source.id)][1])
        }
    })
})

it('rolls back all batches when a later import batch fails', async () => {
    await withLivingMemoryRepository(async (_ctx, repository) => {
        const targetPresetId = 'rollback-import-target'
        const entries = Array.from({ length: 102 }, (_, index) => {
            const id =
                index < 100
                    ? index.toString(16).padStart(64, '0')
                    : 'f'.repeat(64)
            return createExportEntry(id, index)
        })
        const data: LivingMemoryPresetExport = {
            version: 1,
            exportedAt: '2026-08-06T00:00:00.000Z',
            sourcePresetId: 'rollback-import-source',
            entries,
            userProfiles: [],
            presetSpeakers: []
        }

        await assert.rejects(
            repository.importPresetData(targetPresetId, data),
            /preset import failed during entries batch 2\/2/
        )
        assert.deepEqual(
            await repository.listEntriesByPreset(targetPresetId),
            []
        )

        const created = await repository.createMemory(
            {
                conversationId: 'rollback-health-check',
                presetId: targetPresetId
            },
            {
                type: 'fact',
                content: 'database remains writable after rollback'
            }
        )
        assert.equal(
            created.content,
            'database remains writable after rollback'
        )
    })
})

it('rolls back an import whose entry or profile ID belongs to another preset', async () => {
    await withLivingMemoryRepository(async (_ctx, repository) => {
        const source = 'A', target = 'B'
        await repository.createMemory({ presetId: source, conversationId: '' }, { type: 'fact', content: 'original' })
        const alice = testSpeaker('Alice')
        const people = await repository.registerSpeakers(source, [alice])
        await repository.replaceUserProfile(source, { speakerKey: people.get(alice.speakerKey)!.speakerKey, speakerLabel: 'Alice', content: 'profile' })
        const original = await repository.exportPresetData(source)
        const file = { ...original, sourcePresetId: target }
        await assert.rejects(repository.importPresetData(target, file), /ID 已属于其他预设/)
        file.entries[0]!.id = 'new-entry'
        await assert.rejects(repository.importPresetData(target, file), /ID 已属于其他预设/)
        assert.deepEqual(await repository.listEntriesByPreset(target), [])
        assert.equal((await repository.listEntriesByPreset(source)).length, 1)
        assert.equal((await repository.listUserProfilesByPreset(source)).length, 1)
    })
})

it('rolls back profile ID collisions within the same preset', async () => {
    await withLivingMemoryRepository(async (_, repo) => {
        const user = testSpeaker('Alice')
        const people = await repo.registerSpeakers('p', [user])
        const { speakerKey } = people.get(user.speakerKey)!
        await repo.replaceUserProfile('p', {
            speakerKey, speakerLabel: 'Alice', content: '原画像'
        })
        const file = await repo.exportPresetData('p')
        const other = testSpeaker('Bob')
        Object.assign(file.presetSpeakers[0], other, {
            accounts: [{ platform: other.platform, speakerId: other.speakerId, nickname: other.speakerLabel }]
        })
        file.userProfiles[0].speakerKey = other.speakerKey
        await assert.rejects(repo.importPresetData('p', file), /画像 ID 已属于其他用户/)
        assert.equal((await repo.listUserProfilesByPreset('p'))[0].speakerKey, speakerKey)
    })
})
