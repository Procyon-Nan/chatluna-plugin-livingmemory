import { it } from 'node:test'
import assert from 'node:assert/strict'
import { withLivingMemoryRepository } from './persistence-test-utils.ts'

const presetId = 'preset-indexed-mutations'
const scope = { presetId, conversationId: 'conversation-1' }

const sessionMemory = {
    type: 'fact' as const,
    content: '整理后的记忆',
    summary: '整理后的摘要',
    keywords: ['整理'],
    sentiment: 'neutral',
    importance: 0.5
}

it('rolls back split entries, source archival and speaker links together', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const source = await repository.createMemory(
            scope,
            { type: 'fact', content: '两个主题' },
            ['alice']
        )
        const beforeLinks = await ctx.database.get(
            'living_memory_entry_speaker',
            { presetId }
        )
        const originalTransact = ctx.database.transact
        const transact = originalTransact.bind(ctx.database)
        ctx.database.transact = callback =>
            transact(async database => {
                await callback(database)
                throw new Error('injected transaction failure')
            })
        try {
            await assert.rejects(
                repository.splitMemory(presetId, source.id, [
                    { ...sessionMemory, speakerKeys: ['alice'] },
                    { ...sessionMemory, speakerKeys: [] }
                ]),
                /injected transaction failure/
            )
        } finally {
            ctx.database.transact = originalTransact
        }
        assert.deepEqual(await repository.listEntriesByPreset(presetId), [
            source
        ])
        assert.deepEqual(
            await ctx.database.get('living_memory_entry_speaker', { presetId }),
            beforeLinks
        )
    })
})
