import { PostExtractionTrace } from '../src/service/workflows/dream/post_extraction_trace.ts'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { estimateMessageTokens } from '@chatluna/utils'
import type { Context } from 'cordis'
import type { ChatOptions as ChatRequest } from '@chatluna/ai-runtime/ops'
import { Schema } from '@chatluna/schema'
import type { ChatBlock, ChatToolCallBlock } from '@chatluna/message'
import { logger } from './workflow-test-utils.ts'
import { buildDreamMemoryBatchPrompt } from '../src/service/prompts/dream.ts'
import { DreamSessionHistory } from '../src/service/workflows/dream/session/history.ts'
import { runDreamSession } from '../src/service/workflows/dream/session/runner.ts'
import {
    createDreamSessionState,
    getDreamCoverage,
    recordDreamOperation
} from '../src/service/workflows/dream/session/state.ts'
import type { DreamBatch, DreamRunInput } from '../src/service/workflows/dream/types.ts'
import type { LivingMemoryLoopTool } from '../src/service/workflows/tool_call.ts'

interface ChatFold {
    finish: { kind: 'tool-calls' | 'stop' }
    content: readonly ChatBlock[]
    text: string
    toolCalls: readonly ChatToolCallBlock[]
    usage?: { inputTokens?: number }
}

const cluster = (id: string): DreamBatch => ({
    id,
    entries: [
        {
            id,
            presetId: 'preset',
            type: 'fact',
            content: `正文 ${id}`,
            summary: `摘要 ${id}`,
            keywords: ['关键词'],
            sentiment: '平静',
            importance: 0.7,
            speakerKeys: [],
            sourceConversationId: null,
            updatedAt: new Date('2026-10-19T01:00:00Z')
        }
    ]
})

const toolCall = (name: string, input: unknown, id: string) => {
    const block: ChatToolCallBlock = {
        type: 'tool-call',
        toolCallId: id as never,
        toolName: name,
        input: input as never
    }
    return block
}

const callFold = (...blocks: ChatToolCallBlock[]): ChatFold => ({
    finish: { kind: 'tool-calls' },
    content: blocks,
    text: '',
    toolCalls: blocks
})

const textFold = (text: string): ChatFold => ({
    finish: { kind: 'stop' },
    content: [{ type: 'text', text }],
    text,
    toolCalls: []
})

const checkedArgs = Schema.object({
    memoryIds: Schema.array(Schema.string()).required(),
    reason: Schema.string().required()
})

const updateArgs = Schema.object({
    memoryId: Schema.string().required()
})

const check = (memoryIds: string[], id: string) =>
    toolCall(
        'living_memory_checked_memory',
        { memoryIds, reason: '内容准确完整' },
        id
    )

/**
 * 构造一轮可重复使用的会话输入。`respond` 收到的请求就是 `ctx.chatluna.chat`
 * 的入参，可以直接断言历史、工具清单与模型地址。
 */
const createRun = (options: {
    respond: (request: ChatRequest, index: number) => ChatFold
    mode?: DreamRunInput['mode']
    batches?: (string | string[])[]
    maxTokenLimit?: number
}) => {
    const requests: ChatRequest[] = []
    const batches = options.batches ?? ['a', 'b']
    const state = createDreamSessionState(batches.flatMap((batch) => batch), options.mode)
    state.batches = batches.map((batch, index) => {
        if (typeof batch === 'string') return cluster(batch)
        return {
            id: `batch-${index}`,
            entries: batch.flatMap((id) => cluster(id).entries)
        }
    })
    const checked: LivingMemoryLoopTool = {
        name: 'living_memory_checked_memory',
        description: '检查记忆',
        args: checkedArgs,
        async run(input: unknown) {
            const { memoryIds } = input as { memoryIds: string[] }
            recordDreamOperation(state, memoryIds, 'kept')
            return { warnings: [] }
        }
    }
    const update: LivingMemoryLoopTool = {
        name: 'living_memory_update_memory',
        description: '更新记忆',
        args: updateArgs,
        async run(input: unknown) {
            const { memoryId } = input as { memoryId: string }
            recordDreamOperation(state, [memoryId], 'updated')
            return '更新成功'
        }
    }
    const tools = [checked, update] as LivingMemoryLoopTool[]
    const ctx = {
        logger,
        chatluna: {
            chat: async (request: ChatRequest) => {
                requests.push(request)
                return options.respond(request, requests.length)
            }
        }
    } as unknown as Context
    return {
        requests,
        tools,
        run: (overrides: { signal?: AbortSignal } = {}) =>
            runDreamSession({
                repository: { findMemoryIds: async () => [] },
                ctx,
                model: 'test-model',
                maxTokenLimit: options.maxTokenLimit ?? 1_000_000,
                presetId: 'preset',
                assistantLabel: '角色',
                presetPrompt: '人设',
                speakers: ['a', 'b'].map(id => ({
                    id, presetId: 'preset', speakerKey: id, speakerLabel: id,
                    speakerAliases: [], speakerId: id, platform: 'test',
                    createdAt: new Date(), updatedAt: new Date()
                })),
                state,
                tools,
                ...overrides
            }),
        state
    }
}

const userTexts = (request: ChatRequest | undefined) =>
    (request?.messages ?? [])
        .filter((message) => message.role === 'user')
        .map((message) =>
            message.content
                .map((block) => (block.type === 'text' ? block.text : ''))
                .join('')
        )

it('pairs every post-extraction tool result across groups and repeated model call IDs', async () => {
    const run = createRun({
        mode: 'post-extraction',
        batches: [['a', 'b'], ['c']],
        respond: (_, index) => index === 1
            ? callFold(check(['a'], 'same'), check(['b'], 'same'))
            : callFold(check(['c'], 'same'))
    })
    const calls: string[] = []
    const results: string[] = []
    run.state.trace = new PostExtractionTrace({
        async call(input) { calls.push(input.id) },
        async result(id) { results.push(id) },
        async end() {}
    })
    await run.run()
    assert.equal(new Set(calls).size, 3)
    assert.deepEqual(results, calls)
})

it('drives the dream conversation with stable prefixes and paired tools', async () => {
    const run = createRun({
        batches: [['a', 'b']],
        respond: (_request, index) =>
            index === 1
                ? callFold(
                      toolCall(
                          'living_memory_update_memory',
                          { memoryId: 'a' },
                          'update-1'
                      ),
                      check(['a'], 'check-a')
                  )
                : callFold(check(['b'], 'check-b'))
    })
    await run.run()

    assert.equal(run.requests.length, 2)
    const progress = userTexts(run.requests[1]).at(-1)!
    assert.match(progress, /当前批次尚未处理的记忆 ID：b\n/u)
    assert.doesNotMatch(progress, /本轮模型请求或工具执行失败|次模型调用内未完成/u)
    assert.deepEqual(getDreamCoverage(run.state), {
        targetCount: 2,
        processedCount: 2,
        unprocessedMemoryIds: []
    })
    assert.equal(run.requests[0]!.toolChoice, 'required')
    assert.match(run.requests[0]!.system!, /可以跨批整理/u)
    assert.equal(run.requests[1]!.system, run.requests[0]!.system)
    // 第二轮在首轮历史之上追加：system 与批次输入保持同一前缀。
    assert.deepEqual(
        run.requests[1]!.messages.slice(0, run.requests[0]!.messages.length),
        run.requests[0]!.messages
    )
    assert.deepEqual(
        run.requests[1]!.messages.map((message) => message.role),
        ['user', 'assistant', 'tool', 'tool', 'user']
    )
    assert.deepEqual(
        run.requests[1]!.messages
            .filter((message) => message.role === 'tool')
            .map((message) =>
                message.content
                    .filter((block) => block.type === 'tool-result')
                    .map((block) => block.toolCallId)
            )
            .flat(),
        ['update-1', 'check-a']
    )
    for (const request of run.requests) {
        assert.equal(request.model, 'test-model')
        assert.equal(request.toolSpecs?.length, 2)
    }
})

it('keeps the current tool result when compression removes an older call to the same tool', async () => {
    const run = createRun({
        batches: ['a', ['b', 'c']],
        respond: (request, index) => {
            if (!request.toolSpecs) return textFold('已检查 a。')
            if (index === 1) return callFold(check(['a'], 'check-a'))
            if (index === 2) return { ...callFold(check(['b'], 'check-b')), usage: { inputTokens: 200_000 } }
            return callFold(check(['c'], 'check-c'))
        }
    })
    await run.run()

    const messages = JSON.stringify(run.requests.at(-1)!.messages)
    assert.match(messages, /check-b/u)
    assert.doesNotMatch(messages, /check-a/u)
})

it('keeps successful work, retries ineffective rounds and moves on after three consecutive failures', async () => {
    const run = createRun({
        batches: ['a', 'b', 'c'],
        respond: (_request, index) => {
            if (index === 1) return callFold(check(['a'], 'first'))
            if (index === 2 || index === 5) {
                throw new Error('request failed')
            }
            if (index === 3) {
                return callFold(toolCall('missing', {}, 'bad'))
            }
            if (index === 4) {
                return callFold(
                    toolCall(
                        'living_memory_update_memory',
                        { memoryId: 'a' },
                        'update'
                    )
                )
            }
            if (index < 8) return textFold('这一批结束了')
            return callFold(check(['c'], 'last'))
        }
    })
    await run.run()

    assert.equal(run.requests.length, 8)
    for (const nextRequest of [run.requests[2], run.requests[5]]) {
        assert.match(userTexts(nextRequest).at(-1)!, /request failed/u)
    }
    assert.deepEqual(
        getDreamCoverage(run.state).unprocessedMemoryIds,
        ['b']
    )
    assert.equal(run.state.skippedBatches.length, 1)
    assert.deepEqual(run.state.skippedBatches[0]!.memoryIds, ['b'])
    assert.ok(
        userTexts(run.requests[7]).some((text) => text.includes('跳过本批'))
    )
})

it('limits repeated updates of processed memories to sixty rounds and preserves partial batch results', async () => {
    const run = createRun({
        batches: [['a', 'b'], 'c'],
        respond: (_request, index) => {
            if (index === 1) return callFold(check(['a'], 'a'))
            if (index <= 60) {
                return callFold(
                    toolCall(
                        'living_memory_update_memory',
                        { memoryId: 'a' },
                        `update-${index}`
                    )
                )
            }
            return callFold(check(['c'], 'c'))
        }
    })
    await run.run()

    assert.equal(run.requests.length, 61)
    assert.deepEqual(
        getDreamCoverage(run.state).unprocessedMemoryIds,
        ['b']
    )
    assert.match(run.state.skippedBatches[0]!.reason, /60/u)
})

it('stops further writes when cancelled between tools in one response', async () => {
    const controller = new AbortController()
    const run = createRun({
        respond: () =>
            callFold(check(['a'], 'a'), check(['b'], 'b'))
    })
    const checkedTool = run.tools[0]!
    run.tools[0] = {
        ...checkedTool,
        async run(input: unknown) {
            const result = await checkedTool.run(input)
            controller.abort(new Error('disposed'))
            return result
        }
    } as LivingMemoryLoopTool

    await assert.rejects(
        run.run({ signal: controller.signal }),
        /disposed/u
    )
    assert.deepEqual([...run.state.processedMemoryIds], ['a'])
})

it('compresses only older batches and retains complete current input', async () => {
    const compressionRequests: ChatRequest[] = []
    const history = new DreamSessionHistory(
        {
            chatluna: {
                chat: async (request: ChatRequest) => {
                    compressionRequests.push(request)
                    return textFold('早期结论与相关 ID')
                }
            }
        } as unknown as Context,
        'test-model',
        '固定系统'
    )
    history.startBatch('早期记忆')
    history.messages.push({
        role: 'assistant',
        content: [
            { type: 'reasoning', text: '历史压缩前的模型思考' },
            toolCall('living_memory_checked_memory', { ids: ['a'] }, 'early-call')
        ]
    })
    const current = buildDreamMemoryBatchPrompt(cluster('current').entries.map(entry => ({ ...entry, sourceLabel: '来源 · unknown' })), [])
    history.startBatch(current)
    history.messages.push({
        role: 'tool',
        content: [
            {
                type: 'tool-result',
                toolCallId: 'current-call' as never,
                toolName: 'living_memory_checked_memory',
                output: { type: 'text', value: '当前结果'.repeat(1000) }
            }
        ]
    })
    history.recordUsage({ inputTokens: 200_000 })

    const signal = new AbortController().signal
    const messages = await history.prepareMessages(1_000_000, signal)
    assert.equal(getEventListeners(signal, 'abort').length, 0)
    assert.equal(messages[0]!.role, 'user')
    assert.match(
        String((messages[0]!.content[0] as { text: string }).text),
        /早期结论/u
    )
    assert.equal(
        String((messages[1]!.content[0] as { text: string }).text),
        current
    )
    assert.equal(compressionRequests.length, 1)
    const compressionInput = JSON.stringify(compressionRequests[0]!.messages)
    assert.match(compressionInput, /历史压缩前的模型思考/u)
    assert.ok(
        compressionInput.includes('早期记忆'),
        '压缩输入包含更早批次'
    )
    assert.ok(
        !compressionInput.includes('current-call'),
        '压缩输入不包含当前批次的工具交换'
    )
})

it('uses only reported input for the threshold, without local estimates', async () => {
    let calls = 0
    const history = new DreamSessionHistory(
        {
            chatluna: {
                chat: async () => {
                    calls++
                    return textFold('摘要')
                }
            }
        } as unknown as Context,
        'test-model',
        'system'
    )
    history.startBatch('旧'.repeat(310_000))
    history.startBatch('当前完整字段')
    assert.equal((await history.prepareMessages(990_000)).length, 2)
    history.recordUsage({ inputTokens: 199_999 })
    assert.equal((await history.prepareMessages(990_000)).length, 2)
    assert.equal(calls, 0)
    history.recordUsage({ inputTokens: 200_000 })
    const compressed = await history.prepareMessages(990_000)
    assert.match(
        String((compressed[0]!.content[0] as { text: string }).text),
        /dream_history_summary/u
    )
    assert.equal(calls, 1)
})

it('leaves old history intact after a failed compression', async () => {
    let fail = true
    const history = new DreamSessionHistory(
        {
            chatluna: {
                chat: async () => {
                    if (fail) throw new Error('summary failed')
                    return textFold('保留结论')
                }
            }
        } as unknown as Context,
        'test-model',
        'system'
    )
    history.startBatch('早期记忆')
    history.startBatch('当前完整字段')
    history.recordUsage({ inputTokens: 200_000 })
    history.recordUsage(undefined)
    history.recordUsage({ inputTokens: Number.NaN })
    await assert.rejects(
        history.prepareMessages(990_000),
        /summary failed/u
    )
    fail = false
    const messages = await history.prepareMessages(990_000)
    assert.equal(
        String((messages[1]!.content[0] as { text: string }).text),
        '当前完整字段'
    )
})

it('rejects oversized input instead of letting the host drop current batch messages', async () => {
    const history = new DreamSessionHistory(
        { chatluna: { chat: async () => textFold('unused') } } as unknown as Context,
        'test-model',
        'system'
    )
    history.startBatch('当前完整字段'.repeat(1000))
    history.messages.push({
        role: 'user',
        content: [{ type: 'text', text: '继续' }]
    })
    const budget = history.messages.reduce((size, entry) => size + estimateMessageTokens(entry),
        estimateMessageTokens({ content: [{ type: 'text', text: 'system' }] }))
    await history.prepareMessages(budget)
    await assert.rejects(
        history.prepareMessages(budget - 1),
        /输入超过模型可用预算/u
    )
})

it('includes seed and changed memory speakers but excludes checked-only speakers', async () => {
    const run = createRun({
        mode: 'post-extraction',
        batches: [['a', 'b']],
        respond: () => callFold(
            toolCall('living_memory_update_memory', { memoryId: 'a' }, 'update'),
            check(['b'], 'check')
        )
    })
    run.state.involvedSpeakerKeys = new Set(['seed'])
    for (const entry of run.state.batches[0].entries) entry.speakerKeys = [entry.id]
    await run.run()
    assert.deepEqual(run.state.involvedSpeakerKeys, new Set(['seed', 'a']))
})

it('limits the post-extraction prompt to the current group and reports partial coverage', async () => {
    const run = createRun({
        mode: 'post-extraction',
        batches: [['a', 'b']],
        respond: (_request, index) => index === 1 ? callFold(check(['a'], 'a')) : textFold('完成')
    })
    await run.run()
    assert.match(run.requests[0]!.system!, /只能操作当前批次的记忆 ID，以及本批工具返回的新 ID/u)
    assert.equal(getDreamCoverage(run.state).processedCount, 1)
    assert.deepEqual(
        getDreamCoverage(run.state).unprocessedMemoryIds,
        ['b']
    )
})
