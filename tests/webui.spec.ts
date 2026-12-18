import assert from 'node:assert/strict'
import type { Context } from 'cordis'
import Routing from '@chatluna/routing'
import { loadMemorySourceMessages } from '../src/service/app/query_projections.ts'
import { renderMemoriesForModel, renderMemorySourceMessagesForModel } from '../src/service/prompts/memory_entries.ts'
import { buildDreamMemoryBatchPrompt } from '../src/service/prompts/dream.ts'
import { formatTranscriptHeader } from '../src/service/transcript/header.ts'
import { routeIdOf, type RouteIdentity } from '@chatluna/satori'
import { LivingMemoryChatHistory } from '../src/service/chat_history.ts'
import { FrameworkHistoryFixture, historyMessage } from './chat-history-test-utils.ts'
import type { Schema } from '@chatluna/schema'
import type { LivingMemoryEntriesSnapshot, LivingMemoryProfilesSnapshot, MemoryNode } from '../src/contracts/webui.ts'
import { testSpeaker, withLivingMemoryRepository } from './persistence-test-utils.ts'
import { livingMemoryWebUI } from '../src/service/app/webui.ts'
import { LivingMemoryAdminService } from '../src/service/app/admin_service.ts'
import type { LivingMemoryAdminDeps } from '../src/service/app/admin_service.ts'
import { LivingMemoryMutationService } from '../src/service/app/mutation_service.ts'
import { LivingMemoryPresetPersonaService } from '../src/service/memory/preset_persona.ts'
import type { LivingMemoryRepository } from '../src/service/persistence/repository.ts'
import { DEFAULT_CONFIG } from '../src/service.ts'
import type { MemoryVectorIndexStatus } from '../src/contracts/vector_index.ts'

/**
 * 只实现被测状态与动作用到的 `chatluna_webui` 接口：注册时收集，读取时按
 * key 取参返回。真实服务的权限校验与推送由框架提供，不在这里重复。
 */
const createWebUI = () => {
    const states = new Map<string, (params: any) => unknown>()
    const refresh = new Map<string, readonly string[]>()
    const actions = new Map<string, (...args: any[]) => unknown>()
    const events: string[] = []

    const chatluna_webui = {
        refresh: (key: string) => events.push(key),
        state: (key: string, options: { get: (params: any) => unknown; refreshOn: readonly string[] }) => {
            states.set(key, options.get)
            refresh.set(key, options.refreshOn)
            return () => {}
        },
        action: (name: string, options: { input: Schema }, handler: (...args: any[]) => unknown) => {
            actions.set(name, (input, action) => handler(options.input.parse(input), action))
            return () => {}
        }
    }

    return {
        chatluna_webui,
        permissions: { levelOf: async () => Number.POSITIVE_INFINITY },
        emit: (event: string) => events.push(event),
        states,
        refresh,
        actions,
        events,
        read: async (key: string, params?: unknown) => {
            const get = states.get(key)
            assert.ok(get !== undefined, `state ${key} is not registered`)
            return await get(params)
        },
        call: async (name: string, input: unknown) => {
            const handler = actions.get(name)
            assert.ok(handler !== undefined, `action ${name} is not registered`)
            return await handler(input, { user: 'test' })
        }
    }
}

const adminOf = (ctx: Context, repository: LivingMemoryRepository) =>
    new LivingMemoryAdminService({
        config: DEFAULT_CONFIG,
        repository,
        presetPersona: new LivingMemoryPresetPersonaService(ctx, DEFAULT_CONFIG, repository),
        mutations: new LivingMemoryMutationService(
            repository,
            {
                applyMutation: async () => {},
                clearPreset: async () => {},
                reconcilePreset: async () => {},
                waitForMaintenance: async () => {},
                assertPresetReady: () => {},
                startRebuild: () => {}
            } as never,
            ctx.logger
        ),
        listPresetIds: async () => ['preset-1'],
        cleanupConversation: async () => {},
        vectorIndex: {
            getStatus: (): MemoryVectorIndexStatus => ({
                state: 'idle',
                manifest: null,
                presets: [],
                currentJobId: null,
                lastError: null
            })
        }
    } as unknown as LivingMemoryAdminDeps)

const withWebUI = async (
    callback: (
        ctx: Context,
        repository: LivingMemoryRepository,
        ui: ReturnType<typeof createWebUI>
    ) => Promise<void>
) => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const ui = createWebUI()
        ctx.on('livingmemory/change', () => ui.emit('livingmemory/change'))
        livingMemoryWebUI(
            {
                logger: ctx.logger,
                effect: ctx.effect.bind(ctx),
                get: ctx.get.bind(ctx),
                on: ctx.on.bind(ctx),
                chatluna_webui: ui.chatluna_webui,
                permissions: ui.permissions,
                get database() { return ctx.database },
                get routing() { return ctx.routing },
                emit: ui.emit
            } as never,
            {
                admin: adminOf(ctx, repository),
                repository
            }
        )
        await callback(ctx, repository, ui)
    })
}

const seed = (
    ctx: Context,
    repository: LivingMemoryRepository,
    content: string,
    status: 'active' | 'archived' = 'active'
) =>
    repository.createMemory(
        { presetId: 'preset-1', conversationId: '' },
        { type: 'fact', content, status },
        []
    )

it('lists every preset once in the status snapshot', async () => {
    await withWebUI(async (_ctx, _repository, ui) => {
        const status = (await ui.read('livingmemory.status')) as {
            presets: string[]
        }
        assert.deepEqual(status.presets, ['preset-1'])
        assert.ok(ui.refresh.get('livingmemory.status')?.includes('livingmemory/index-change'))
    })
})

it('refreshes the management page when the native memory service starts or stops', async () => {
    await withWebUI(async (ctx, _repository, ui) => {
        const status = () => ui.read('livingmemory.status')
        assert.partialDeepStrictEqual(await status(), { nativeMemoryActive: false })
        const native = ctx.plugin(scope => { scope.provide('memory', {}) })
        await native
        assert.ok(ui.events.includes('livingmemory.status'))
        assert.partialDeepStrictEqual(await status(), { nativeMemoryActive: true })
        ui.events.length = 0
        await native.dispose()
        assert.ok(ui.events.includes('livingmemory.status'))
        assert.partialDeepStrictEqual(await status(), { nativeMemoryActive: false })
    })
})

it('reads only the selected preset’s persona and distinguishes an empty card from a missing snapshot', async () => {
    await withWebUI(async (_ctx, repository, ui) => {
        for (const presetId of ['A', 'B']) {
            await repository.upsertPresetPersona({
                presetId, card: `正文 ${presetId}`, source: 'generated', rawHash: 'hash',
                totalLines: 1, deletedLines: 0, usedRawFallback: false
            })
        }
        const read = (presetId: string) => ui.read('livingmemory.persona', { presetId })
        assert.partialDeepStrictEqual(await read('A'), { persona: { presetId: 'A', card: '正文 A' } })
        assert.partialDeepStrictEqual(await read('B'), { persona: { presetId: 'B', card: '正文 B' } })
        assert.deepEqual(await read('C'), { persona: null })
    })
})

it('projects entries with their facets and total', async () => {
    await withWebUI(async (ctx, repository, ui) => {
        await seed(ctx, repository, '第一条')
        await seed(ctx, repository, '第二条', 'archived')

        const snapshot = (await ui.read('livingmemory.entries', {
            presetId: 'preset-1',
            status: 'all'
        })) as LivingMemoryEntriesSnapshot

        assert.equal(snapshot.total, 2)
        assert.equal(snapshot.facets.statuses.active, 1)
        assert.equal(snapshot.facets.statuses.archived, 1)
        assert.equal(snapshot.entries.length, 2)
    })
})

it('creates the first memory in a preset and reads edited fields back from the list', async () => {
    await withWebUI(async (_ctx, repository, ui) => {
        const presetId = 'new-preset'
        const user = testSpeaker('Alice')
        await repository.registerSpeakers(presetId, [user])
        const memory = {
            type: 'fact', status: 'archived',
            content: '周五聚餐', summary: '聚餐安排', sentiment: '期待',
            importance: 0, keywords: ['晚餐'], speakerKeys: [user.speakerKey]
        }
        const { id } = await ui.call('livingmemory.create', { presetId, ...memory }) as { id: string }
        const read = async () => (await ui.read('livingmemory.entries', {
            presetId, status: 'all'
        }) as LivingMemoryEntriesSnapshot).entries[0]

        assert.partialDeepStrictEqual(await read(), {
            ...memory, id, presetId, sourceLabel: '来源 · unknown'
        })
        await ui.call('livingmemory.update', { id, sentiment: '开心', importance: 0.85 })
        assert.partialDeepStrictEqual(await read(), { ...memory, sentiment: '开心', importance: 0.85 })

        const revision = {
            type: 'plan', status: 'active', content: '改到周六',
            summary: '更改日期', keywords: [], sentiment: null, importance: null, speakerKeys: []
        }
        await ui.call('livingmemory.update', { id, ...revision })
        const edited = await read()
        assert.partialDeepStrictEqual(edited, revision)
        assert.deepEqual(edited?.keywords, [])
        assert.deepEqual(edited?.speakerKeys, [])
    })
})

it('offers registered speakers in the selected preset even without a profile', async () => {
    await withWebUI(async (_ctx, repository, ui) => {
        const alice = testSpeaker('爱丽丝')
        await repository.registerSpeakers('preset-1', [alice])
        await repository.registerSpeakers('preset-2', [testSpeaker('鲍勃')])

        assert.deepEqual(await ui.read('livingmemory.speakers', { presetId: 'preset-1' }), [alice])
    })
})

it('lists all active memories for the profile user by update time then importance', async () => {
    await withWebUI(async (ctx, repository, ui) => {
        const presetId = 'preset-1'
        const speaker = testSpeaker('小明')
        const { speakerKey, speakerLabel } = speaker
        await repository.registerSpeakers(presetId, [speaker])
        const create = (content: string, importance: number, status: 'active' | 'archived' = 'active', preset = presetId) =>
            repository.createMemory({ presetId: preset, conversationId: '' }, {
                type: 'fact', content, importance, status
            }, [speakerKey])
        const older = await create('旧记忆', 1)
        const low = await create('次要记忆', 0.2)
        const high = await create('重要记忆', 0.8)
        await create('已归档', 1, 'archived')
        await create('其他预设', 1, 'active', 'other')
        await seed(ctx, repository, '无关联')
        await ctx.database.set('living_memory_entry', { id: older.id }, { updatedAt: new Date('2026-01-01') })
        await ctx.database.set('living_memory_entry', { id: { $in: [low.id, high.id] } }, { updatedAt: new Date('2026-01-02') })
        await repository.replaceUserProfile(presetId, {
            speakerKey, speakerLabel, content: '画像'
        })

        const snapshot = await ui.read('livingmemory.profiles', { presetId }) as LivingMemoryProfilesSnapshot
        assert.equal(snapshot.total, 1)
        assert.equal(snapshot.profiles[0]?.speakerLabel, '小明')
        assert.equal(snapshot.profiles[0]?.linkedMemoryCount, 3)
        assert.equal(typeof snapshot.profiles[0]?.updatedAt, 'number')
        const entries = await ui.read('livingmemory.profileMemories', { presetId, speakerKey }) as LivingMemoryEntriesSnapshot['entries']
        assert.deepEqual(entries.map(entry => entry.id), [high.id, low.id, older.id])
    })
})

it('searches profile names and platform IDs within the selected preset before pagination', async () => {
    await withWebUI(async (_ctx, repository, ui) => {
        for (const [presetId, names] of Object.entries({ A: ['Alice', 'Alina', 'Bob'], B: ['Alison'] })) {
            const speakers = names.map(name => testSpeaker(name, ['Alice', 'Alison'].includes(name) ? '0012345' : name))
            await repository.registerSpeakers(presetId, speakers)
            for (const { speakerKey, speakerLabel } of speakers) {
                await repository.replaceUserProfile(presetId, {
                    speakerKey, speakerLabel, content: speakerLabel
                })
            }
        }
        const names: string[] = []
        for (const page of [1, 2]) {
            const result = await ui.read('livingmemory.profiles', { presetId: 'A', keyword: ' ALI ', pageSize: 1, page }) as LivingMemoryProfilesSnapshot
            assert.equal(result.total, 2)
            names.push(...result.profiles.map(profile => profile.speakerLabel))
        }
        assert.deepEqual(names.sort(), ['Alice', 'Alina'])
        const rows = await ui.read('livingmemory.profiles', { presetId: 'A', keyword: ' 0123 ' }) as LivingMemoryProfilesSnapshot
        assert.deepEqual(rows.profiles.map(p => [p.speakerLabel, p.speakerId, p.platform]), [['Alice', '0012345', 'onebot']])
    })
})

async function seedConversation(ctx: Context, kind: 'guild' | 'user', name: string) {
    const platform = 'onebot'
    const selfId = 'bot'
    const id = '42'
    const conversationId = routeIdOf({ platform, selfId, isDirect: kind === 'user', userId: id, channelId: id })
    const peer = `${platform}:${selfId}:${kind}:${id}`
    await ctx.database.create('chatluna_conversations', { key: conversationId, peer, headSessionId: kind })
    await ctx.database.create('chatluna_peers', { key: peer, platform, selfId, kind, id, name })
    return { conversationId, peer }
}

it('does not refresh the management page on snapshot changes', async () => {
    await withWebUI(async (_ctx, repository, ui) => {
        const scope = { presetId: 'preset-1', conversationId: null }
        await repository.upsertSnapshot(scope, '', [])
        await repository.clearSnapshot(scope)
        assert.deepEqual(ui.events, [])
    })
})

it('replays matching nodes in creation order and loads details only in the selected preset', async () => {
    await withWebUI(async (ctx, repository, ui) => {
        const first = await seed(ctx, repository, '周五聚餐')
        const last = await seed(ctx, repository, '周六聚餐', 'archived')
        await seed(ctx, repository, '读书')
        await ctx.get('database')!.set('living_memory_entry', { id: first.id }, {
            createdAt: new Date('2025-01-01'), updatedAt: new Date('2030-01-01')
        })
        const filter = { presetId: 'preset-1', keyword: '聚餐', status: 'all' }
        const nodes = await ui.read('livingmemory.nodes', filter) as MemoryNode[]
        assert.deepEqual(nodes.map(node => node.id), [first.id, last.id])
        assert.equal(nodes[0].label, '周五聚餐')
        assert.ok(!('content' in nodes[0]))
        const page = await ui.read('livingmemory.entries', filter) as LivingMemoryEntriesSnapshot
        assert.deepEqual(await ui.read('livingmemory.entry', { presetId: filter.presetId, id: first.id }), page.entries[0])
        assert.equal(await ui.read('livingmemory.entry', { presetId: 'other', id: first.id }), null)
    })
})

it('selects matching memories and permanently deletes only archived entries from the preset', async () => {
    await withWebUI(async (ctx, repository, ui) => {
        const active = await seed(ctx, repository, '周五聚餐')
        const archived = await seed(ctx, repository, '周六聚餐')
        const kept = await seed(ctx, repository, '读书')
        const other = await repository.createMemory(
            { presetId: 'other', conversationId: '' }, { type: 'fact', content: '异地聚餐' }
        )
        await ui.call('livingmemory.update', { id: archived.id, status: 'archived' })
        const filter = { presetId: 'preset-1', keyword: '聚餐', status: 'all' }
        const page = await ui.read('livingmemory.entries', { ...filter, pageSize: 1 }) as LivingMemoryEntriesSnapshot
        assert.equal(page.entries.length, 1)
        assert.equal(page.total, 2)
        const selection = await ui.call('livingmemory.listMemorySelection', filter) as { id: string; status: string }[]
        assert.deepEqual(new Map(selection.map(row => [row.id, row.status])), new Map([[active.id, 'active'], [archived.id, 'archived']]))
        const ids = selection.map(row => row.id)
        const result = await ui.call('livingmemory.deleteMemories', {
            presetId: filter.presetId, ids: [...ids, other.id, active.id]
        })
        assert.deepEqual(result, { deleted: 1 })
        assert.equal((await repository.getEntryById(active.id))?.status, 'active')
        assert.equal(await repository.getEntryById(archived.id), undefined)
        const archive = await ui.call('livingmemory.archiveMemories', { presetId: filter.presetId, ids })
        assert.deepEqual(archive, { archived: 1 })
        assert.equal((await repository.getEntryById(active.id))?.status, 'archived')
        assert.equal((await repository.getEntryById(kept.id))?.status, 'active')
        assert.ok(await repository.getEntryById(other.id))
    })
})

it('overwrites a profile with the edited text', async () => {
    await withWebUI(async (ctx, repository, ui) => {
        const speaker = testSpeaker('小明')
        await repository.registerSpeakers('preset-1', [speaker])
        await repository.replaceUserProfile('preset-1', {
            speakerKey: speaker.speakerKey,
            speakerLabel: speaker.speakerLabel,
            content: '旧内容'
        })
        const [profile] = await repository.listUserProfilesByPreset('preset-1')

        await ui.call('livingmemory.updateProfile', {
            id: profile!.id,
            content: '新内容'
        })

        const [updated] = await repository.listUserProfilesByPreset('preset-1')
        assert.equal(updated?.content, '新内容')
    })
})
it('resolves source names for the management list and tools without exporting stored labels', async () => {
    await withWebUI(async (ctx, repository, ui) => {
        await ctx.plugin(Routing)
        await ctx.database.prepared()
        const presetId = 'preset-1'
        for (const [kind, name, label] of [
            ['guild', '读书群', '来源 · 「读书群」（群聊 ID：42）'],
            ['user', '小林', '来源 · 「小林」（用户 ID：42）']
        ] as const) {
            const { conversationId, peer } = await seedConversation(ctx, kind, name)
            const entry = await repository.createMemory({ presetId, conversationId }, { type: 'fact', content: name })
            await ctx.database.set('living_memory_entry', { id: entry.id }, { sourceLabel: '文件中的名称' })

            const page = await ui.read('livingmemory.entries', { presetId }) as LivingMemoryEntriesSnapshot
            assert.equal(page.entries.find(item => item.id === entry.id)?.sourceLabel, label)
            const hits = await repository.getSearchEntriesByPresetAndIds(presetId, [entry.id])
            assert.equal(hits[0].sourceLabel, label)
            const dreamEntries = await repository.listDreamEntriesByPreset(presetId)
            const batch = buildDreamMemoryBatchPrompt(await repository.withSourceLabels(dreamEntries), [])
            assert.ok(batch.split('\n').includes(label))
            assert.ok(renderMemoriesForModel(hits).split('\n').includes(label))
            const messages = await loadMemorySourceMessages(repository, presetId, entry.id)
            assert.ok(renderMemorySourceMessagesForModel(messages!).split('\n').includes(label))
            const exportFile = await repository.exportPresetData(presetId)
            const exported = exportFile.entries.find(item => item.id === entry.id)!
            assert.equal(exported.sourceConversationId, conversationId)
            assert.equal(Object.hasOwn(exported, 'sourceLabel'), false)
            await ctx.database.set('chatluna_peers', { key: peer }, { name: '42' })
            await ctx.database.set('living_memory_entry', { id: entry.id }, { sourceLabel: label })
            assert.equal((await repository.getEntriesWithSources(presetId, [entry.id]))[0].sourceLabel, '来源 · unknown')
        }
    })
})

it('uses the observed channel for extraction and never labels a shared conversation with the first group', async () => {
    await withWebUI(async (ctx, repository, ui) => {
        await ctx.plugin(Routing)
        await ctx.database.prepared()
        const scope = { presetId: 'scope', sessionId: 'session', conversationId: 'custom:shared' }
        const identity = (isDirect: boolean, id: string): RouteIdentity => ({
            platform: 'onebot', selfId: 'bot', isDirect, guildId: isDirect ? undefined : id, channelId: id,
            userId: isDirect ? id : 'someone'
        })
        const actual = identity(false, 'B')
        const latest = identity(true, 'C')
        const framework = new FrameworkHistoryFixture(scope.conversationId)
        framework.channel = { routeId: routeIdOf(actual), identity: actual }
        ctx.provide('chat_observer')
        ctx.set('chat_observer', framework as never)
        const peerKey = (id: string) => `onebot:bot:guild:${id}`
        await ctx.database.create('chatluna_conversations', { key: scope.conversationId, peer: peerKey('A') })
        for (const [id, name] of [['A', '甲群'], ['B', '乙群']]) {
            await ctx.database.create('chatluna_peers', { key: peerKey(id), platform: 'onebot', selfId: 'bot', kind: 'guild', id, name })
        }

        const rows = framework.messages
        rows.push(historyMessage(1, '乙群中的聊天', { routeId: routeIdOf(actual), cid: 'onebot:B' }))
        const history = new LivingMemoryChatHistory(framework)
        history.locate(scope.conversationId, rows[0])
        const batch = await history.after(scope, -1)
        assert.equal(await formatTranscriptHeader(ctx, batch), '以下是来自「乙群」（群聊 ID：B）的聊天记录：')

        const [entry] = await repository.appendMemories(scope, [{ role: 'user', content: '乙群中的聊天', transcriptLines: ['乙群中的聊天'] }], [{
            type: 'fact', content: '乙群中的聊天', summary: '摘要', keywords: [], sentiment: '平静', importance: 0.5, speakerKeys: []
        }])
        const page = await ui.read('livingmemory.entries', { presetId: scope.presetId }) as LivingMemoryEntriesSnapshot
        assert.equal(page.entries[0].sourceLabel, '来源 · unknown')
        assert.equal((await repository.getSearchEntriesByPresetAndIds(scope.presetId, [entry.id]))[0].sourceLabel, '来源 · unknown')

        const fromB = await repository.createMemory({ ...scope, conversationId: routeIdOf(actual) }, { type: 'fact', content: '乙群' })
        const exported = await repository.exportPresetData(scope.presetId)
        await repository.importPresetData(scope.presetId, exported)
        const [restored] = await repository.getEntriesWithSources(scope.presetId, [fromB.id])
        assert.equal(restored.sourceConversationId, routeIdOf(actual))
        assert.equal(restored.sourceLabel, '来源 · 「乙群」（群聊 ID：B）')

        // 同一私聊后来只报了用户号，不能盖掉之前消息中的昵称或目录里的昵称。
        framework.channel = { routeId: routeIdOf(latest), identity: latest }
        const dm = (i: number, name: string) => historyMessage(i, '私聊', { cid: 'onebot:C', routeId: routeIdOf(latest), userId: 'C', name })
        rows.push(dm(2, '小林'), dm(3, 'C'))
        const dmHistory = () => history.after(scope, -1, Infinity, routeIdOf(latest))
        assert.equal(await formatTranscriptHeader(ctx, await history.after(scope, -1, Infinity, routeIdOf(actual))), '以下是来自「乙群」（群聊 ID：B）的聊天记录：')
        assert.equal(await formatTranscriptHeader(ctx, await dmHistory()), '以下是来自「小林」（用户 ID：C）的聊天记录：')
        await ctx.database.create('chatluna_peers', { key: 'onebot:bot:user:C', platform: 'onebot', selfId: 'bot', kind: 'user', id: 'C', name: '联系人小林' })
        rows.splice(0, 2)
        assert.equal(await formatTranscriptHeader(ctx, await dmHistory()), '以下是来自「联系人小林」（用户 ID：C）的聊天记录：')
    })
})

it('renames a person before profile generation and keeps the name in injection and search', async () => {
    await withWebUI(async (_, repo, ui) => {
        const presetId = 'preset-1'
        const user = testSpeaker('账号昵称', '42')
        const { speakerKey } = user
        await repo.registerSpeakers(presetId, [user])
        await ui.call('livingmemory.renameSpeaker', { presetId, speakerKey, name: '小林' })
        const directory = await ui.read('livingmemory.profiles', { presetId, keyword: '账号昵称' }) as LivingMemoryProfilesSnapshot
        assert.equal(directory.profiles[0].speakerLabel, '小林')
        assert.equal(directory.profiles[0].id, null)
        await repo.replaceUserProfile(presetId, { speakerKey, speakerLabel: '小林', content: '画像' })
        await ui.call('livingmemory.renameSpeaker', { presetId, speakerKey, name: '林先生' })
        await repo.registerSpeakers(presetId, [{ ...user, speakerLabel: '另一个昵称' }])
        const [profile] = await repo.listUserProfilesByPreset(presetId)
        assert.equal(profile.speakerLabel, '林先生')
        const turn = await repo.userProfiles.resolveTurn(presetId,
            new Map([[user.speakerKey, { name: '群名片', userId: user.speakerId }]]))
        assert.match(turn.users, /群名片#42.*林先生/)
        const memory = await repo.createMemory({ presetId, conversationId: 'c' },
            { type: 'fact', content: '小林的旧记忆' }, [speakerKey])
        const [match] = await repo.getSearchEntriesByPresetAndIds(presetId, [memory.id])
        assert.deepEqual(match.speakerLabels, ['林先生'])
        assert.equal(match.content, '小林的旧记忆')
    })
})
