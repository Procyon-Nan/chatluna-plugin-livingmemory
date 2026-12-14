import assert from 'node:assert/strict'
import { withLivingMemoryRepository } from './persistence-test-utils.ts'

const agenticItem = {
    finalText: '我记得张三在准备考试。',
    toolCallSummary: {
        searchTexts: ['张三在准备考试'],
        searchKeywords: [],
        maxCandidates: 30
    },
    matchedMemories: []
}

it('clears all revisions of one snapshot without touching other presets or conversations', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const scope = { presetId: 'one', conversationId: 'A' }
        for (const id of ['old', 'latest']) {
            await ctx.database.create('living_memory_snapshot', {
                ...scope, id, query: '', items: [], createdAt: new Date()
            })
        }
        const otherPreset = { ...scope, presetId: 'two' }
        const otherConversation = { ...scope, conversationId: 'B' }
        await repository.upsertSnapshot(otherPreset, '', [agenticItem])
        await repository.upsertSnapshot(otherConversation, '', [agenticItem])
        assert.equal(await repository.clearSnapshot(scope), true)
        assert.equal(await repository.getLatestSnapshotByScope(scope), undefined)
        assert.ok(await repository.getLatestSnapshotByScope(otherPreset))
        assert.ok(await repository.getLatestSnapshotByScope(otherConversation))
    })
})

it('updates the latest snapshot and removes stale duplicates', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const scope = {
            conversationId: 'conversation-1',
            presetId: 'preset-1'
        }
        await ctx.database.create('living_memory_snapshot', {
            id: 'snapshot-old',
            ...scope,
            query: 'old query',
            items: [],
            createdAt: new Date('2026-07-14T00:00:00.000Z')
        })
        await ctx.database.create('living_memory_snapshot', {
            id: 'snapshot-latest',
            ...scope,
            query: 'latest query',
            items: [],
            createdAt: new Date('2026-07-14T01:00:00.000Z')
        })

        await repository.upsertSnapshot(scope, 'replacement query', [
            agenticItem
        ])

        const stored = await repository.listSnapshotsByPreset(scope.presetId)
        assert.equal(stored.length, 1)
        assert.equal(stored[0].id, 'snapshot-latest')
        assert.equal(stored[0].query, 'replacement query')
        assert.deepEqual(stored[0].items, [agenticItem])

        const deleted = await repository.deleteSnapshot(stored[0].id)
        assert.equal(deleted?.id, stored[0].id)
        assert.equal(await repository.deleteSnapshot(stored[0].id), undefined)
    })
})
