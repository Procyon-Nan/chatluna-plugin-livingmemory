import { it } from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from 'cordis'
import type { ChatSpecMessage } from '@chatluna/ai'
import type { ChatBlock, ChatToolCallBlock } from '@chatluna/message'
import { LivingMemoryDreamService } from '../src/service/workflows/dream/service.ts'
import { LivingMemoryMutationService } from '../src/service/app/mutation_service.ts'
import { bisectDreamMemories } from '../src/service/workflows/dream/semantic/bisect.ts'
import { createMemoryContentHash } from '../src/service/vector_index/hashes.ts'
import { withLivingMemoryRepository } from './persistence-test-utils.ts'
import { logger, scope } from './workflow-test-utils.ts'

interface ChatRequest {
    messages: readonly ChatSpecMessage[]
}

interface ChatFold {
    finish: { kind: 'tool-calls' | 'stop' }
    content: readonly ChatBlock[]
    text: string
    toolCalls: readonly ChatToolCallBlock[]
}

const toolCallFold = (name: string, input: unknown): ChatFold => {
    const block: ChatToolCallBlock = {
        type: 'tool-call',
        toolCallId: `call-${name}-${Math.random().toString(36).slice(2, 8)}` as never,
        toolName: name,
        input: input as never
    }
    return { finish: { kind: 'tool-calls' }, content: [block], text: '', toolCalls: [block] }
}

const textFold = (text: string): ChatFold => ({
    finish: { kind: 'stop' },
    content: [{ type: 'text', text }],
    text,
    toolCalls: []
})

const runService = async (
    respond: (request: ChatRequest, round: number) => ChatFold,
    signal?: AbortSignal
) => withLivingMemoryRepository(async (_ctx, repository) => {
    const entries = await Promise.all(
        Array.from({ length: 31 }, (_, i) =>
            repository.createMemory(
                scope,
                {
                    type: 'fact' as const,
                    content: `正文 ${i}`,
                    summary: `摘要 ${i}`,
                    keywords: ['共同主题'],
                    sentiment: '平静',
                    importance: 0.5
                },
                []
            )
        )
    )
    let rounds = 0
    const ctx = {
        logger,
        chatluna: {
            chat: async (request: ChatRequest) => respond(request, ++rounds)
        },
        ai: {
            caps: async () => ({ contextWindow: 1_000_000 })
        }
    } as unknown as Context
    const mutations = new LivingMemoryMutationService(
        repository,
        {
            assertPresetReady: () => {},
            waitForMaintenance: async () => {},
            applyMutation: async () => {},
            clearPreset: async () => {},
            reconcilePreset: async () => {
                throw new Error('unexpected reconcile')
            }
        },
        logger
    )
    const persona = { resolveOrGenerateCardText: async () => '测试人设' }
    const service = new LivingMemoryDreamService(
        ctx,
        { mainModel: 'test' },
        repository,
        mutations,
        {
            queryDreamNeighbors: async () => ({
                generation: 'test',
                available: false,
                completed: 0,
                reason: 'index-absent',
                rows: []
            }),
            readVectorSnapshot: async (_presetId, ids) => ({
                embeddingModelId: 'test',
                dimension: 2,
                generation: 'test',
                missingMemoryIds: [],
                items: ids.map((id) => ({
                    memoryId: id,
                    status: 'active',
                    contentHash: createMemoryContentHash(
                        entries.find((entry) => entry.id === id)!.content
                    ),
                    vector: new Float32Array([1, 0])
                }))
            })
        },
        {
            refine: async () => {
                throw new Error('initial batching uses bisect')
            },
            bisect: async (input) => bisectDreamMemories(input)
        },
        () => {},
        persona,
        { searchMemoriesDetailed: async () => [] }
    )
    return service.run(scope.presetId, signal, { mode: 'full' })
})

/** 当前批次里的记忆 ID：取最后一条 `<dream_input>` 用户消息。 */
const currentIds = (request: ChatRequest) => {
    const batch = [...request.messages].reverse().find(
        (message) =>
            message.role === 'user' &&
            message.content.some(
                (block) =>
                    block.type === 'text' &&
                    block.text.startsWith('<dream_input>')
            )
    )!
    const text = batch.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
    return [...text.matchAll(/^id=(.+)$/gm)].map((match) => match[1])
}

const checked = (ids: string[]) =>
    toolCallFold('living_memory_checked_memory', {
        memoryIds: ids,
        reason: '内容准确且无需改动'
    })

it('runs the production Dream service through real tools across batches and records coverage', async () => {
    const batchSizes: number[] = []
    const result = await runService((request) => {
        const ids = currentIds(request)
        batchSizes.push(ids.length)
        return checked(ids)
    })
    assert.equal(result.status, 'completed')
    assert.equal(result.entryCount, 31)
    assert.equal(result.processedCount, 31)
    assert.equal(batchSizes.length, 2)
    assert.ok(batchSizes.every((size) => size <= 30))
})

it('retains completed operations and missing IDs when the session fatally fails', async () => {
    const controller = new AbortController()
    const result = await runService(
        (request, round) => {
            if (round === 1) return checked([currentIds(request)[0]])
            controller.abort(new Error('session aborted'))
            return textFold('')
        },
        controller.signal
    )
    assert.equal(result.status, 'failed')
    assert.equal(result.processedCount, 1)
    assert.equal(result.unprocessedMemoryIds.length, 30)
    assert.match(result.error ?? '', /session aborted/)
})
