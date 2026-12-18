import { it } from 'node:test'
import assert from 'node:assert/strict'
import type { MemoryEntryStatus } from '../src/contracts/memory.ts'
import type { AttributedMemoryItem } from '../src/contracts/workflows.ts'
import { LivingMemoryRepository } from '../src/service/persistence/repository.ts'
import { withLivingMemoryRepository as withRepository } from './persistence-test-utils.ts'

const scope = {
    conversationId: 'conversation-1',
    presetId: 'preset-1'
}

const createExtractedItem = (
    label: string,
    speakerKeys: string[]
): AttributedMemoryItem => ({
    type: 'fact',
    content: `${label} content`,
    keywords: [label],
    summary: `${label} summary`,
    sentiment: 'neutral',
    importance: 0.5,
    speakerKeys
})

const createMemory = (
    repository: LivingMemoryRepository,
    label: string,
    status: MemoryEntryStatus
) =>
    repository.createMemory(
        scope,
        {
            type: 'fact',
            status,
            content: `${label} content`,
            keywords: [label],
            summary: `${label} summary`,
            sentiment: 'neutral',
            importance: 0.5
        },
        [`${label}-speaker`]
    )

it('maintains active memory speaker links across memory lifecycle changes', async () => {
    await withRepository(async (ctx, repository) => {
        const memory = await createMemory(repository, 'memory', 'active')
        const activeKeys = async () => {
            const links = await ctx.database.get('living_memory_entry_speaker', { presetId: scope.presetId })
            return [...new Set(links.map(link => link.speakerKey))].sort()
        }
        assert.deepEqual(
            await activeKeys(),
            ['memory-speaker']
        )

        await repository.updateMemory(memory.id, {
            speakerKeys: ['replacement-speaker']
        })
        assert.deepEqual(
            await repository.listActiveMemorySpeakerLinks(scope.presetId, [
                'memory-speaker',
                'replacement-speaker'
            ]),
            [
                {
                    speakerKey: 'replacement-speaker',
                    memoryId: memory.id
                }
            ]
        )

        await repository.archiveActiveEntries(scope.presetId, [memory.id])
        assert.deepEqual(
            await activeKeys(),
            []
        )

        await repository.updateMemory(memory.id, { status: 'active' })
        assert.deepEqual(
            await activeKeys(),
            ['replacement-speaker']
        )

        await repository.deleteEntries(scope.presetId, [memory.id])
        assert.deepEqual(
            await activeKeys(),
            []
        )

        // Extraction 写入同样维护关联索引：多用户记忆按用户逐行建立，
        // speakerKeys 为空的记忆不产生关联行。
        const [shared, solo, anonymous] = await repository.appendMemories(
            scope,
            [
                {
                    role: 'user',
                    content: 'shared, solo, anonymous',
                    transcriptLines: ['shared, solo, anonymous']
                }
            ],
            [
                createExtractedItem('shared', ['speaker-a', 'speaker-b']),
                createExtractedItem('solo', ['speaker-a']),
                createExtractedItem('anonymous', [])
            ]
        )
        assert.deepEqual(
            await activeKeys(),
            ['speaker-a', 'speaker-b']
        )
        assert.deepEqual(
            (
                await repository.listActiveMemorySpeakerLinks(scope.presetId, [
                    'speaker-a'
                ])
            ).map((link) => link.memoryId),
            [shared.id, solo.id].sort((left, right) =>
                left.localeCompare(right)
            )
        )
        assert.deepEqual(
            await repository.listActiveMemorySpeakerLinks(scope.presetId, [
                'speaker-b'
            ]),
            [{ speakerKey: 'speaker-b', memoryId: shared.id }]
        )
        const links = await ctx.database.get(
            'living_memory_entry_speaker',
            {},
            ['memoryId']
        )
        assert.equal(links.length, 3)
        assert.equal(
            links.some((link) => link.memoryId === anonymous.id),
            false
        )
    })
})
