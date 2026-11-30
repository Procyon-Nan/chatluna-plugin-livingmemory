import assert from 'node:assert/strict'
import type {
    MemoryEntryRecord,
    MemoryEntryStatus,
    MemoryEntryType
} from '../src/contracts/memory.ts'
import { withLivingMemoryRepository } from './persistence-test-utils.ts'
import type { MemoryListQuery } from '../src/contracts/rpc.ts'

const createMemory = (
    index: number,
    type: MemoryEntryType,
    status: MemoryEntryStatus
): MemoryEntryRecord => {
    const createdAt = new Date(Date.UTC(2026, 6, 1, 0, 0, index))
    return {
        id: `memory-${index}`,
        presetId: 'preset-1',
        speakerKeys: [],
        type,
        status,
        content: `content-${index}`,
        keywords: [`keyword-${index}`],
        summary: null,
        sentiment: null,
        importance: null,
        sourceConversationId: null,
        sourceOrigins: [],
        createdAt,
        updatedAt: createdAt
    }
}

const queryDatabase = (items: MemoryEntryRecord[], query: MemoryListQuery) =>
    withLivingMemoryRepository(async (ctx, repository) => {
        await ctx.database.upsert('living_memory_entry', items)
        return {
            list: await repository.entries.listMemoryPage(query),
            selected: await repository.entries.listMemorySelection(query)
        }
    })

it('returns complete memory facets independently from pagination limits', async () => {
    const items = Array.from({ length: 150 }, (_, index) => {
        const status = index < 90 ? 'active' : 'archived'
        const type = index % 3 === 0 ? 'fact' : 'preference'
        return createMemory(index, type, status)
    })

    const { list: result } = await queryDatabase(items, {
        presetId: 'preset-1',
        page: 1,
        pageSize: 100000
    })

    assert.equal(result.items.length, 100)
    assert.equal(result.pageSize, 100)
    assert.deepEqual(result.facets.statuses, {
        active: 90,
        archived: 60,
        all: 150
    })
    assert.equal(result.facets.types.active.fact, 30)
    assert.equal(result.facets.types.active.preference, 60)
    assert.equal(result.facets.types.archived.fact, 20)
    assert.equal(result.facets.types.archived.preference, 40)
    assert.equal(result.facets.types.all.fact, 50)
    assert.equal(result.facets.types.all.preference, 100)
})

it('keeps facets preset-wide while filtering the returned memory page', async () => {
    const items = [
        createMemory(1, 'fact', 'active'),
        createMemory(2, 'plan', 'active'),
        createMemory(3, 'fact', 'archived')
    ]

    const { list: result } = await queryDatabase(items, {
        presetId: 'preset-1',
        type: 'fact',
        status: 'active',
        keyword: 'content-1'
    })

    assert.deepEqual(
        result.items.map((item) => item.id),
        ['memory-1']
    )
    assert.equal(result.total, 1)
    assert.deepEqual(result.facets.statuses, {
        active: 2,
        archived: 1,
        all: 3
    })
    assert.equal(result.facets.types.active.fact, 1)
    assert.equal(result.facets.types.active.plan, 1)
    assert.equal(result.facets.types.archived.fact, 1)
})

it('returns ids of all memories matching type and status filters', async () => {
    const items = [
        createMemory(1, 'fact', 'active'),
        createMemory(2, 'plan', 'active'),
        createMemory(3, 'fact', 'archived'),
        createMemory(4, 'fact', 'active')
    ]

    const { selected: selection } = await queryDatabase(items, {
        presetId: 'preset-1',
        type: 'fact',
        status: 'active'
    })

    assert.deepEqual(selection.toSorted((a, b) => a.id.localeCompare(b.id)), [{ id: 'memory-1', status: 'active' }, { id: 'memory-4', status: 'active' }])
})

it('matches keyword against content and keywords in id filtering', async () => {
    const items = [
        createMemory(1, 'fact', 'active'),
        createMemory(2, 'plan', 'active'),
        createMemory(3, 'fact', 'active')
    ]

    const { selected: byContent } = await queryDatabase(items, {
        presetId: 'preset-1',
        keyword: 'content-2'
    })
    const { selected: byKeyword } = await queryDatabase(items, {
        presetId: 'preset-1',
        keyword: 'KEYWORD-3'
    })

    assert.deepEqual(byContent, [{ id: 'memory-2', status: 'active' }])
    assert.deepEqual(byKeyword, [{ id: 'memory-3', status: 'active' }])
})

it('selects the same memories as the filtered list', async () => {
    const items = Array.from({ length: 30 }, (_, index) => {
        const status = index < 20 ? 'active' : 'archived'
        const type = index % 2 === 0 ? 'fact' : 'plan'
        return createMemory(index, type, status)
    })
    const filter = {
        presetId: 'preset-1',
        status: 'all' as const,
        keyword: 'content-1'
    }

    const { list: listed, selected } = await queryDatabase(items, {
        ...filter,
        page: 1,
        pageSize: 100
    })

    assert.deepEqual(
        new Map(selected.map(item => [item.id, item.status])),
        new Map(listed.items.map(item => [item.id, item.status]))
    )
})

it('paginates and selects archived entries by their stored speaker keys', async () => {
    const rows = [createMemory(1, 'fact', 'archived'), createMemory(2, 'fact', 'active'), createMemory(3, 'plan', 'archived')]
    for (const row of rows) row.speakerKeys = ['a']
    const { list, selected } = await queryDatabase(rows, { presetId: 'preset-1', speakerKey: 'a', status: 'archived', pageSize: 1, page: 2 })
    assert.equal(list.total, 2)
    assert.deepEqual(list.items.map(row => row.id), ['memory-1'])
    assert.deepEqual(selected.map(row => row.id), ['memory-3', 'memory-1'])
})
