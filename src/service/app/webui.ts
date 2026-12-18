import type { Context } from 'cordis'
import { Schema } from '@chatluna/schema'
import type {} from '../../contracts/webui_live.ts'
import { requireActionLevel } from '@chatluna/ui-server'
import type {} from '@chatluna/ui-server'
import type {} from '@chatluna/permission'
import type {} from '@chatluna/server'
import type { LivingMemoryAdminService } from './admin_service.ts'
import type { LivingMemoryRepository } from '../persistence/repository.ts'
import type {
    LivingMemoryEntriesSnapshot,
    LivingMemoryEntryView,
    LivingMemoryPersonaView,
    LivingMemoryProfilesSnapshot,
    LivingMemoryProfileView,
    LivingMemorySearchHitView,
    LivingMemoryStatusSnapshot
} from '../../contracts/webui.ts'
import type {
    LivingMemoryPresetExport,
    MemoryEntryWithSource,
    PresetPersonaCardInfo
} from '../../contracts/memory.ts'
import type { MemoryListFilter, MemoryListQuery, UserProfileListItem, UserProfileListQuery } from '../../contracts/rpc.ts'
import { memoryEntryStatuses, memoryEntryTypes } from '../../contracts/memory.ts'

/** 管理页写操作要求的权限等级。 */
const WRITE_LEVEL = 4

const entryFields = {
    summary: Schema.string(),
    sentiment: Schema.string(),
    importance: Schema.number().min(0).max(1),
    status: Schema.union(memoryEntryStatuses),
    // 省略数组时保留原值；显式传 [] 才清空。
    keywords: Schema.array(Schema.string()).optional().default(undefined),
    speakerKeys: Schema.array(Schema.string()).optional().default(undefined)
}

interface LivingMemoryWebUI {
    admin: LivingMemoryAdminService
    repository: LivingMemoryRepository
}

/**
 * 管理页的数据面。只做两件事：把管理服务的返回值投影成界面视图，把写操作
 * 转给管理服务。
 */
export const livingMemoryWebUI = (ctx: Context, ui: LivingMemoryWebUI) => {
    const refreshOn = ['livingmemory/change'] as const

    const entryFilters = {
        presetId: Schema.string().required(),
        status: Schema.union(['active', 'archived', 'all'] as const),
        type: Schema.union(memoryEntryTypes),
        keyword: Schema.string(),
        speakerKey: Schema.string()
    }

    ctx.chatluna_webui.state('livingmemory.nodes', {
        params: Schema.object(entryFilters),
        get: async (filter: MemoryListFilter) => {
            const rows = await ui.repository.entries.listMemoryNodes(filter)
            return rows.map(row => ({
                id: row.id,
                type: row.type,
                status: row.status,
                speakerKeys: row.speakerKeys,
                keywords: row.keywords,
                importance: row.importance,
                createdAt: row.createdAt.getTime(),
                label: row.summary || row.content.slice(0, 100)
            }))
        },
        refreshOn
    })

    ctx.chatluna_webui.state('livingmemory.entry', {
        params: Schema.object({ presetId: Schema.string().required(), id: Schema.string().required() }),
        get: async ({ presetId, id }: { presetId: string; id: string }) => {
            const [entry] = await ui.repository.getEntriesWithSources(presetId, [id])
            return entry ? toEntryView(entry) : null
        },
        refreshOn
    })

    ctx.chatluna_webui.state('livingmemory.entries', {
        params: Schema.object({
            ...entryFilters,
            page: Schema.natural(),
            pageSize: Schema.natural()
        }),
        get: async (
            params: { presetId: string } & Partial<MemoryListQuery>
        ): Promise<LivingMemoryEntriesSnapshot> => {
            const result = await ui.admin.listMemories(params)
            return {
                presetId: params.presetId,
                entries: result.items.map(toEntryView),
                facets: result.facets,
                total: result.total,
                page: result.page,
                pageSize: result.pageSize
            }
        },
        refreshOn
    })

    ctx.chatluna_webui.state('livingmemory.speakers', {
        params: Schema.object({ presetId: Schema.string().required() }),
        get: async ({ presetId }: { presetId: string }) => {
            const speakers = await ui.admin.listPresetSpeakers(presetId)
            return speakers.map(({ speakerKey, speakerLabel, accounts: [{ platform, speakerId }] }) => ({ speakerKey, speakerLabel, platform, speakerId }))
        },
        refreshOn
    })

    ctx.chatluna_webui.state('livingmemory.persona', {
        params: Schema.object({ presetId: Schema.string().required() }),
        get: async ({ presetId }: { presetId: string }) => {
            const card = await ui.admin.getPresetPersona(presetId)
            return { persona: card ? toPersonaView(card) : null }
        },
        refreshOn
    })

    ctx.chatluna_webui.state('livingmemory.profiles', {
        params: Schema.object({
            presetId: Schema.string().required(),
            keyword: Schema.string(),
            page: Schema.natural(),
            pageSize: Schema.natural()
        }),
        get: async (query: UserProfileListQuery): Promise<LivingMemoryProfilesSnapshot> => {
            const result = await ui.admin.listUserProfiles(query)
            const counts = await ui.repository.countActiveMemoriesBySpeaker(
                query.presetId, result.items.map(profile => profile.speakerKey)
            )
            return {
                presetId: query.presetId,
                profiles: result.items.map(profile => toProfileView(profile, counts.get(profile.speakerKey) ?? 0)),
                total: result.total,
                page: result.page,
                pageSize: result.pageSize
            }
        },
        refreshOn
    })

    ctx.chatluna_webui.state('livingmemory.profileMemories', {
        params: Schema.object({ presetId: Schema.string().required(), speakerKey: Schema.string().required() }),
        get: async ({ presetId, speakerKey }: { presetId: string; speakerKey: string }) => {
            const entries = await ui.repository.listProfileMemories(presetId, speakerKey)
            return entries.map(toEntryView)
        },
        refreshOn
    })

    ctx.chatluna_webui.state('livingmemory.status', {
        get: async (): Promise<LivingMemoryStatusSnapshot> => ({
            ...ui.admin.status,
            presets: await ui.admin.listPresetIds(),
            nativeMemoryActive: ctx.get('memory') !== undefined
        }),
        refreshOn: ['livingmemory/index-change', ...refreshOn]
    })

    ctx.on('internal/service', name => {
        if (name === 'memory') ctx.chatluna_webui.refresh('livingmemory.status')
    })

    // ── 写操作 ────────────────────────────────────────────────────────

    ctx.chatluna_webui.action(
        'livingmemory.create',
        {
            input: Schema.object({
                presetId: Schema.string().required(),
                conversationId: Schema.string(),
                userId: Schema.string(),
                channelId: Schema.string(),
                type: Schema.union(memoryEntryTypes).required(),
                content: Schema.string().required(),
                ...entryFields
            }).role('strict')
        },
        async (input, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            const { presetId, conversationId, userId, channelId, speakerKeys, ...memory } = input
            const entry = await ui.admin.createMemory(
                { presetId, conversationId: conversationId ?? '', userId, channelId },
                memory,
                speakerKeys
            )
            return { id: entry.id }
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.update',
        {
            input: Schema.object({
                id: Schema.string().required(),
                type: Schema.union(memoryEntryTypes),
                content: Schema.string(),
                ...entryFields
            }).role('strict')
        },
        async (input, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            const { id, ...patch } = input
            await ui.admin.updateMemory(id, patch)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.listMemorySelection',
        { input: Schema.object(entryFilters) },
        async (filter, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            return ui.admin.listMemorySelection(filter)
        }
    )

    const entrySelection = Schema.object({ presetId: Schema.string().required(), ids: Schema.array(Schema.string()).required() })
    ctx.chatluna_webui.action(
        'livingmemory.archiveMemories',
        { input: entrySelection },
        async ({ presetId, ids }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            return ui.admin.archiveMemories(presetId, ids)
        }
    )
    ctx.chatluna_webui.action(
        'livingmemory.deleteMemories',
        { input: entrySelection },
        async ({ presetId, ids }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            return ui.admin.deleteMemories(presetId, ids)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.search',
        {
            input: Schema.object({
                presetId: Schema.string().required(),
                searchTexts: Schema.array(Schema.string()).required(),
                searchKeywords: Schema.array(Schema.string()),
                memoryTypes: Schema.array(Schema.union(memoryEntryTypes)),
                memoryStatus: Schema.union(['active', 'archived', 'all'] as const)
            })
        },
        async ({
            presetId,
            searchTexts,
            searchKeywords,
            memoryTypes,
            memoryStatus
        }): Promise<{ hits: LivingMemorySearchHitView[] }> => {
            const hits = await ui.admin.searchMemoriesDetailed(presetId, {
                searchTexts,
                ...(searchKeywords === undefined ? {} : { searchKeywords }),
                memoryTypes: memoryTypes ?? ['all'],
                ...(memoryStatus === undefined ? {} : { memoryStatus })
            })
            return {
                hits: hits.map((hit) => ({
                    id: hit.id,
                    type: hit.type,
                    content: hit.content,
                    summary: hit.summary,
                    keywords: [...hit.keywords],
                    cosineScore: hit.cosineScore,
                    keywordMatchCount: hit.keywordMatchCount,
                    boostedScore: hit.boostedScore,
                    rerankScore: hit.rerankScore,
                    updatedAt: hit.updatedAt.getTime()
                }))
            }
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.dream',
        { input: Schema.object({ presetId: Schema.string().required() }) },
        async ({ presetId }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            return ui.admin.runDream(presetId)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.savePersona',
        {
            input: Schema.object({
                presetId: Schema.string().required(),
                card: Schema.string().required()
            })
        },
        async ({ presetId, card }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.savePresetPersonaCard(presetId, card)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.resetPersona',
        { input: Schema.object({ presetId: Schema.string().required() }) },
        async ({ presetId }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.resetPresetPersonaCard(presetId)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.renameSpeaker',
        {
            input: Schema.object({
                presetId: Schema.string().required(),
                speakerKey: Schema.string().required(),
                name: Schema.string().required()
            })
        },
        async ({ presetId, speakerKey, name }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.renameSpeaker(presetId, speakerKey, name)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.updateProfile',
        {
            input: Schema.object({
                id: Schema.string().required(),
                content: Schema.string().required()
            })
        },
        async ({ id, content }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.updateUserProfile(id, content)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.deleteProfile',
        { input: Schema.object({ id: Schema.string().required() }) },
        async ({ id }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.deleteUserProfile(id)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.regenerateProfile',
        {
            input: Schema.object({
                presetId: Schema.string().required(),
                speakerKey: Schema.string().required()
            })
        },
        async ({ presetId, speakerKey }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.regenerateUserProfile(presetId, speakerKey)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.exportPreset',
        { input: Schema.object({ presetId: Schema.string().required() }) },
        async ({ presetId }) => ({ data: await ui.admin.exportPreset(presetId) })
    )

    ctx.chatluna_webui.action(
        'livingmemory.importPreset',
        {
            input: Schema.object({
                presetId: Schema.string().required(),
                data: Schema.any().required()
            })
        },
        async ({ presetId, data }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            const summary = await ui.admin.importPreset(
                presetId,
                data as LivingMemoryPresetExport
            )
            return {
                entries: summary.entries,
                userProfiles: summary.userProfiles,
                presetSpeakers: summary.presetSpeakers,
                indexJobId: summary.indexJobId
            }
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.rebuildIndex',
        { input: Schema.object({ presetId: Schema.string().required() }) },
        async ({ presetId }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.reconcileVectorIndex(presetId)
        }
    )

    ctx.chatluna_webui.action(
        'livingmemory.clearPreset',
        { input: Schema.object({ presetId: Schema.string().required() }) },
        async ({ presetId }, action) => {
            await requireActionLevel(ctx, action, WRITE_LEVEL)
            await ui.admin.clearPresetData(presetId)
            ctx.logger.warn(`已清空预设 ${presetId} 的数据`)
        }
    )
}

const toEntryView = (entry: MemoryEntryWithSource): LivingMemoryEntryView => ({
    id: entry.id,
    presetId: entry.presetId,
    type: entry.type,
    status: entry.status,
    content: entry.content,
    summary: entry.summary,
    sentiment: entry.sentiment,
    keywords: [...entry.keywords],
    speakerKeys: [...entry.speakerKeys],
    importance: entry.importance,
    sourceLabel: entry.sourceLabel,
    createdAt: entry.createdAt.getTime(),
    updatedAt: entry.updatedAt.getTime()
})

const toPersonaView = (card: PresetPersonaCardInfo): LivingMemoryPersonaView => ({
    presetId: card.presetId,
    card: card.card,
    source: card.source,
    stale: card.stale,
    updatedAt: card.updatedAt.getTime()
})

const toProfileView = (profile: UserProfileListItem, linkedMemoryCount: number): LivingMemoryProfileView => ({
    id: profile.id,
    speakerKey: profile.speakerKey,
    speakerLabel: profile.speakerLabel,
    accounts: profile.accounts,
    speakerId: profile.accounts[0].speakerId,
    platform: profile.accounts[0].platform,
    content: profile.content,
    linkedMemoryCount,
    updatedAt: profile.updatedAt.getTime()
})
