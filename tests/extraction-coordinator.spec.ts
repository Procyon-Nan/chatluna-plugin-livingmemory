import { LivingMemoryMessageFormatter } from '../src/service/transcript/message_formatter.ts'
import { it } from 'node:test'
import assert from 'node:assert/strict'
import type { AttributedMemoryItem } from '../src/contracts/workflows.ts'
import type { MemoryScope, MemorySourceMessage } from '../src/contracts/memory.ts'
import { LivingMemoryExtractionCoordinator } from '../src/service/workflows/extraction/coordinator.ts'
import { LivingMemoryChatHistory, type ChatHistoryEntry, type ChatHistoryScope } from '../src/service/chat_history.ts'
import { FrameworkHistoryFixture, historyMessage } from './chat-history-test-utils.ts'
import type { LivingMemoryExtractionResult } from '../src/service/workflows/extraction/extractor.ts'
import { createMemoryEntry, scope as baseScope, waitFor } from './workflow-test-utils.ts'

const scope: ChatHistoryScope = { ...baseScope, platform: 'onebot', sessionId: 'session-1' }

const createExtractionResult = (
    overrides: Partial<LivingMemoryExtractionResult> = {}
): LivingMemoryExtractionResult => ({
    extracted: [],
    skippedReason: null,
    parseError: null,
    ...overrides
})

const createExtractedMemory = (): AttributedMemoryItem => ({
    type: 'fact',
    content: 'memory',
    summary: 'memory summary',
    keywords: ['memory'],
    sentiment: 'neutral',
    importance: 0.5,
    speakerKeys: ['speaker-key']
})

function createHarness(options: {
    framework?: FrameworkHistoryFixture
    onExtracted?: () => void
    extract: () => Promise<LivingMemoryExtractionResult>
}) {
    const appended: { scope: MemoryScope; sourceOriginMessages: MemorySourceMessage[] }[] = []
    const inputs: string[] = []
    const warnings: unknown[][] = []
    const messageLog = new TestHistory()
    const coordinator = new LivingMemoryExtractionCoordinator(
        options.framework ? new LivingMemoryChatHistory(options.framework) : messageLog,
        {
            async appendExtractedMemories(scope, sourceOriginMessages, extracted, speakers) {
                appended.push({ scope, sourceOriginMessages })
                const memories = extracted.map((_, i) => createMemoryEntry(String(i)))
                return { memories, warnings: [], speakers }
            }
        },
        new LivingMemoryMessageFormatter({ bindings: undefined, byAccount: async () => new Map() }),
        {
            async extract(input) {
                inputs.push(input)
                return options.extract()
            }
        },
        { resolveOrGenerateCardText: async () => '测试角色' },
        { warn: (...args: unknown[]) => { warnings.push(args) } },
        () => options.onExtracted?.()
    )
    return { coordinator, messageLog, appended, inputs, warnings }
}

/** 测试用框架读取面，稀疏 position 刻意夹入非聊天历史位置。 */
class TestHistory {
    readonly entries: ChatHistoryEntry[] = []
    async head() { return this.entries.at(-1)?.position ?? -1 }
    async after(_scope: ChatHistoryScope, position: number, before = Infinity) {
        return this.entries.filter((entry) => entry.position > position && entry.position < before)
    }
    captureCursor() { return this.entries.at(-1)?.position ?? -1 }
    append(messages: Omit<ChatHistoryEntry, 'position'>[]) {
        for (const message of messages) {
            this.entries.push({ ...message, position: (this.entries.at(-1)?.position ?? -1) + 7 })
        }
    }
}

const entry = (role: 'user' | 'assistant', content: string): Omit<ChatHistoryEntry, 'position'> => ({
    messageId: content,
    platform: 'onebot',
    userId: role === 'assistant' ? 'bot-self' : 'user-1',
    name: role === 'assistant' ? 'bot' : '用户A',
    content: [{ type: 'text', text: content }],
    timestamp: Date.now(),
    role
})

const queueExtraction = (
    { coordinator }: ReturnType<typeof createHarness>,
    initialCursor?: number,
    eligiblePosition?: number
) => coordinator.queue(scope, {
    trigger: { observed: false, record: () => ({ async call() {}, async result() {}, async end() {} }) },
    includeOverheard: false,
    windowMessages: 2,
    enableAutoDream: true,
    formatTranscriptHeader: async () => '聊天记录'
}, initialCursor, eligiblePosition)

/**
 * 排干在 queue 返回之后才调用提取器，断言「没有提取」前须先让出，
 * 否则本不该发生的提取尚未开始，断言恒成立。
 */
const settleDrain = () => new Promise((resolve) => setTimeout(resolve, 20))

it('extracts each source independently when two channels use one custom conversation', async () => {
    const shared = { ...scope, conversationId: 'custom:test' }
    const framework = new FrameworkHistoryFixture(shared.conversationId)
    const h = createHarness({ framework, extract: async () => createExtractionResult({ extracted: [createExtractedMemory()] }) })
    const queue = (routeId: string, boundary = -1) => h.coordinator.queue(shared, {
        trigger: { observed: true, record: () => ({ async call() {}, async result() {}, async end() {} }) },
        routeId, windowMessages: 2, includeOverheard: true, enableAutoDream: false,
        formatTranscriptHeader: async () => '会话记录'
    }, boundary)
    const push = (n: number, routeId: string) => framework.messages.push(historyMessage(n, routeId + n, { routeId, cid: 'onebot:' + routeId }))
    try {
        push(1, 'A')
        push(2, 'B')
        await Promise.all([queue('A'), queue('B')])
        await settleDrain()
        assert.equal(h.inputs.length, 0)
        push(3, 'A')
        push(4, 'B')
        await Promise.all([queue('A'), queue('B')])
        await waitFor(() => h.appended.length === 2, 'two source-specific memories')
        const batches = Object.fromEntries(h.appended.map(({ scope, sourceOriginMessages }) => [
            scope.conversationId, sourceOriginMessages.flatMap(message => message.contentLines!)
        ]))
        assert.deepEqual(batches, { A: ['A1', 'A3'], B: ['B2', 'B4'] })
        h.coordinator.clearByConversation(shared.conversationId)
        const resetAt = 3
        push(5, 'A')
        await queue('A', resetAt)
        await settleDrain()
        assert.equal(h.inputs.length, 2)
    } finally {
        await h.coordinator.stop()
    }
})

it('retries exactly the failed batch when new messages arrive before retry', async () => {
    let calls = 0
    const harness = createHarness({ extract: async () => {
        calls += 1
        if (calls === 1) throw new Error('temporary model failure')
        return createExtractionResult()
    } })
    await queueExtraction(harness)
    harness.messageLog.append([entry('user', 'fixed-q'), entry('assistant', 'fixed-a')])
    await queueExtraction(harness)
    await waitFor(() => harness.warnings.length > 0, 'first failed batch')
    await settleDrain()
    harness.messageLog.append([entry('user', 'later-q'), entry('assistant', 'later-a')])
    await queueExtraction(harness)
    await waitFor(() => harness.inputs.length === 3, 'retry and later batch')
    assert.equal(harness.inputs[0], harness.inputs[1])
    assert.doesNotMatch(harness.inputs[1], /later-q/)
    assert.match(harness.inputs[2], /later-q/)
})

it('does not read a later partially sent turn beyond the completed delivery head', async () => {
    let release!: () => void
    let calls = 0
    const gate = new Promise<void>((resolve) => { release = resolve })
    const harness = createHarness({ extract: async () => {
        calls += 1
        if (calls === 1) await gate
        return createExtractionResult()
    } })
    await queueExtraction(harness)
    harness.messageLog.append([
        entry('user', 'q1'), entry('assistant', 'a1'), entry('user', 'q2'), entry('assistant', 'a2')
    ])
    const completedHead = harness.messageLog.captureCursor()
    await queueExtraction(harness, undefined, completedHead)
    await waitFor(() => calls === 1, 'first extraction running')
    harness.messageLog.append([entry('user', 'q3'), entry('assistant', 'partial-a3')])
    release()
    await waitFor(() => calls === 2, 'drain completed exchanges')
    await settleDrain()
    assert.equal(calls, 2)
    assert.ok(harness.inputs.every((input) => !input.includes('q3')))
    harness.messageLog.append([entry('assistant', 'final-a3')])
    await queueExtraction(harness, undefined, harness.messageLog.captureCursor())
    await waitFor(() => calls === 3, 'next fully sent exchange')
    assert.match(harness.inputs[2], /partial-a3/)
    assert.match(harness.inputs[2], /final-a3/)
})

it('does not retry a saved batch when scheduling the follow-up fails', async () => {
    const h = createHarness({
        extract: async () => createExtractionResult({ extracted: [createExtractedMemory()] }),
        onExtracted: () => { throw new Error('schedule failed') }
    })
    h.messageLog.append([entry('user', 'q'), entry('assistant', 'a')])
    await queueExtraction(h, -1)
    await waitFor(() => h.warnings.length > 0, 'follow-up scheduling failure')
    await queueExtraction(h)
    await settleDrain()
    assert.equal(h.appended.length, 1)
    assert.equal(h.inputs.length, 1)
})
