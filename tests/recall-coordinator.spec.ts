import { it } from 'node:test'
import assert from 'node:assert/strict'
import type { LivingMemoryTranscriptMessage } from '../src/contracts/memory.ts'
import { LivingMemoryRecallCoordinator } from '../src/service/workflows/recall/coordinator.ts'
import { createSnapshotItem, logger, scope as baseScope, waitFor } from './workflow-test-utils.ts'
import { withLivingMemoryRepository } from './persistence-test-utils.ts'

const delivery = {
    routeId: 'route',
    record: () => ({ async call() {}, async result() {}, async end() {} })
}

const scope = { ...baseScope, sessionId: 'session-1' }

const chatHistory: LivingMemoryTranscriptMessage[] = [
    { role: 'assistant', speakerLabel: '助手', contentLines: ['之前的答复'], createdAt: new Date(2026, 6, 1, 8, 0) },
    { role: 'user', speakerLabel: '用户', contentLines: ['记忆查询'], createdAt: new Date(2026, 6, 1, 8, 1) }
]

it('clears a shared snapshot after pending recall without touching the private snapshot', async () => {
    await withLivingMemoryRepository(async (_ctx, repository) => {
        const shared = { presetId: scope.presetId, conversationId: null }
        await repository.upsertSnapshot(scope, '', [createSnapshotItem('private')])
        const gate = Promise.withResolvers<void>()
        const coordinator = new LivingMemoryRecallCoordinator('test/model', { after: async () => [] }, repository, {
            run: async (_settings, _origin, _input, _previous, save) => {
                const item = createSnapshotItem('shared')
                await save(item)
                return item
            }
        }, logger, async () => {
            await gate.promise
            return '聊天记录'
        })
        try {
            await coordinator.queue({ recallIntervalMessages: 2, snapshotMaxLines: 5, enableConversationIsolation: false, snapshotScope: 'preset' }, scope, chatHistory, 1, delivery)
            const cleared = coordinator.clearSnapshot(shared)
            gate.resolve()
            assert.equal(await cleared, true)
            assert.equal(await coordinator.clearSnapshot(shared), false)
            assert.equal((await repository.getLatestSnapshotByScope(scope))?.items[0]?.finalText, 'private')
        } finally {
            gate.resolve()
            await coordinator.stop()
        }
    })
})

it('edits a shared snapshot in order while retaining the triggering conversation', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const bothSaved = Promise.withResolvers<void>()
        const started: string[] = []
        const gate = Promise.withResolvers<void>()
        const coordinator = new LivingMemoryRecallCoordinator('test/model', { after: async () => [] }, repository, {
            run: async (_settings, origin, _input, previous, save) => {
                started.push(origin.conversationId)
                if (origin.conversationId === 'A') await gate.promise
                const item = createSnapshotItem([...previous, origin.conversationId].join('\n'))
                await save(item)
                if (origin.conversationId === 'B') bothSaved.resolve()
                return item
            }
        }, logger, async () => '聊天记录')
        const rules = { recallIntervalMessages: 2, snapshotMaxLines: 5, enableConversationIsolation: false, snapshotScope: 'preset' as const }
        const shared = { presetId: scope.presetId, conversationId: null }
        try {
            await coordinator.queue(rules, { ...scope, conversationId: 'A' }, chatHistory, 1, delivery)
            await waitFor(() => started.length === 1, 'A starts')
            await coordinator.queue(rules, { ...scope, conversationId: 'B' }, chatHistory, 1, delivery)
            assert.deepEqual(started, ['A'])
            gate.resolve()
            await waitFor(() => started.length === 2, 'B starts')
            await bothSaved.promise
            assert.equal((await repository.getLatestSnapshotByScope(shared))?.items[0]?.finalText, 'A\nB')
            assert.equal((await ctx.database.get('living_memory_snapshot', { presetId: scope.presetId })).length, 1)
            await repository.deleteSnapshotsByConversation('A')
            assert.equal((await repository.getLatestSnapshotByScope(shared))?.items[0]?.finalText, 'A\nB')
            assert.equal(await repository.getLatestSnapshotByScope({ ...shared, presetId: 'other' }), undefined)
        } finally {
            gate.resolve()
            await coordinator.stop()
        }
    })
})
