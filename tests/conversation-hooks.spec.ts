import { renderLivingMemoryTranscript } from '../src/service/transcript/transcript_renderer.ts'
import { it } from 'node:test'
import type { LivingMemoryUserProfileRepository } from '../src/service/persistence/user_profiles.ts'
import { testSpeaker, withLivingMemoryRepository } from './persistence-test-utils.ts'
import type { QueueExtractionOptions } from '../src/service/memory/helpers.ts'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import type { RouteSettings } from '../src/routing.ts'
import type { Agent, AgentDispatchEvent, TurnReason } from '@chatluna/agent'
import type { PluginRunEnd, PluginRunInfo, RunAnchor } from '@chatluna/conversations'
import { ChatMessage, contentText, unwrapPromptSection } from '@chatluna/message'
import { CallId, ModelId, ProviderId } from '@chatluna/symbol'
import { absorb } from '@chatluna/chat-observer'
import { createSpeakerKey } from '../src/service/memory/speaker_identity.ts'
import { LivingMemoryRecallCoordinator } from '../src/service/workflows/recall/coordinator.ts'
import { LivingMemoryConversationHooks } from '../src/service/conversation_hooks.ts'
import { LivingMemoryChatHistory } from '../src/service/chat_history.ts'
import type { ChatHistoryScope } from '../src/service/chat_history.ts'
import type { LivingMemoryTranscriptMessage, SnapshotScope } from '../src/contracts/memory.ts'
import { createSnapshotItem, logger, waitFor } from './workflow-test-utils.ts'
import { FrameworkHistoryFixture, historyMessage } from './chat-history-test-utils.ts'

const injectionBody = (content: ChatMessage['content']) => unwrapPromptSection(contentText(content))

const settle = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await new Promise<void>((resolve) => setImmediate(resolve))
}
const model = { provider: ProviderId('test'), model: ModelId('chat') }

function createHarness(config: {
    roster?: LivingMemoryUserProfileRepository
    conversationKey?: string
    overheard?: boolean
    recallInterval?: number
    rules?: Partial<RouteSettings>
    recallResult?: Promise<string | null>
} = {}) {
    const framework = new FrameworkHistoryFixture(config.conversationKey)
    const listeners = new Map<string, ((payload: any) => unknown)[]>()
    const recalls: { scope: ChatHistoryScope; history: LivingMemoryTranscriptMessage[]; position: number }[] = []
    const extractions: { scope: ChatHistoryScope; boundary: number; eligible: number | undefined }[] = []
    const cleared: string[] = []
    const profiles: string[][] = []
    const records: { anchor: RunAnchor; info: PluginRunInfo; end?: PluginRunEnd }[] = []
    const order: string[] = []
    let snapshotText = ''
    let profileText = '测试画像'
    const committed = new WeakMap<Agent, ChatMessage[]>()
    let presetId: string | undefined = 'preset-1'
    let headPresetId: string | undefined = presetId
    const sessionId = 'session-1'
    let drainGate: Promise<unknown> = Promise.resolve()
    const emit = (name: string, payload: unknown) => {
        return Promise.all((listeners.get(name) ?? []).map(listener => listener(payload)))
    }
    const ctx = {
        logger,
        get: (name: string) => name === 'engines' ? { presetOf: (agent: Agent) => agent.options.engine ? presetId : undefined } : undefined,
        on: (name: string, listener: (payload: unknown) => unknown) => {
            const entries = listeners.get(name) ?? []
            entries.push(listener)
            listeners.set(name, entries)
            return () => listeners.set(name, entries.filter((entry) => entry !== listener))
        },
        presets: { get: () => ({ name: '所长' }) },
        conversations: {
            anchor: async (_key: string, { observed }: { observed: string }) => ({ sessionId, observed, seq: 17 }),
            record(anchor: RunAnchor, info: PluginRunInfo) {
                const row: (typeof records)[number] = { anchor, info }
                records.push(row)
                return { end: async (end: PluginRunEnd) => { row.end = end } }
            },
            current: async () => ({ sessionId, presetId: headPresetId }),
            live: () => undefined
        },
        chat: {
            drain: async () => { await drainGate; order.push('drain'); return 1 },
            environmentOf: () => ({ guildName: '测试群' })
        }
    } as unknown as Context
    const history = new LivingMemoryChatHistory(framework)
    const { recallResult } = config
    const repository = {
        getLatestSnapshotByScope: async (scope: SnapshotScope) => snapshotText === '' ? undefined : {
            id: 'snapshot', ...scope,
            query: '', items: [createSnapshotItem(snapshotText)], createdAt: new Date()
        }
    }
    const hooks = new LivingMemoryConversationHooks(ctx, {
        history,
        repository,
        recall: recallResult ? new LivingMemoryRecallCoordinator('test/model', history, {
            ...repository,
            clearSnapshot: async () => false,
            upsertSnapshot: async (_scope, _query, items) => { snapshotText = items[0].finalText }
        }, {
            async run(_settings, _scope, _input, _previous, save) {
                const text = await recallResult
                if (text === null) return null
                const item = createSnapshotItem(text)
                await save(item)
                return item
            }
        }, logger, async messages => renderLivingMemoryTranscript(messages)) : {
            queue: async (_settings: unknown, scope: ChatHistoryScope,
                history: LivingMemoryTranscriptMessage[], position: number) => {
                recalls.push({ scope, history, position })
            },
            clearByConversation: (key: string) => cleared.push(key)
        } as never,
        extraction: {
            queue: async (scope: ChatHistoryScope, _options: QueueExtractionOptions,
                boundary: number, eligible?: number) => {
                order.push('extract')
                extractions.push({ scope, boundary, eligible })
            },
            clearByConversation: () => {}
        } as never,
        roster: config.roster ?? { resolveTurn: async (_preset, speakers) => ({ users: '', keys: [...speakers.keys()] }) },
        userProfiles: { renderForSpeakers: async (_preset: string, keys: string[]) => { profiles.push(keys); return keys.length ? profileText : '' } },
        settingsOf: () => ({
            enableAutoDream: true, enableConversationIsolation: false, snapshotScope: 'conversation', snapshotMaxLines: 5,
            enableSnapshotInjection: true, enableUserProfileInjection: false,
            recallIntervalMessages: config.recallInterval ?? 1, recallHistoryMessages: 20,
            extractionWindowMessages: 2,
            extractionIncludeOverheard: config.overheard ?? false,
            ...config.rules
        })
    })
    hooks.register()
    const agent = (turn = 1, engine?: string) => {
        const messages: ChatMessage[] = []
        const instance = {
            options: { conversationKey: framework.conversationKey, presetId, engine },
            session: { id: sessionId, lastTurn: turn, messages: () => messages },
            pending: []
        } as unknown as Agent
        committed.set(instance, messages)
        return instance
    }
    const user = (position: number) => ChatMessage.user('chat', { meta: { externalId: `m-${position}` } })
    function admit(agent: Agent, turn: number, ...messages: ChatMessage[]) {
        committed.get(agent)!.push(...messages.map(message => ({ ...message, meta: { ...message.meta, turn } })))
    }
    async function open(event: string, agent: Agent, turn: number, input: number | ChatMessage[]) {
        const batch = typeof input === 'number' ? [user(input)] : input
        await emit(event, { agent, turn, input: batch, signal: new AbortController().signal })
        admit(agent, turn, ...batch)
    }
    return {
        framework, hooks, recalls, profiles, records, extractions, cleared, order, agent, user,
        dispatch: (agent: Agent, turn: number, messages: ChatMessage[], wire: AgentDispatchEvent['params']['messages'] = messages) =>
            emit('chatluna/agent-dispatch', { agent, turn, request: { messages }, params: { messages: wire } }),
        engineTurn: (agent: Agent, turn: number, input: number | ChatMessage[]) => open('chatluna/engine-turn', agent, turn, input),
        input: (agent: Agent, message: ChatMessage, state: 'queued' | 'dropped' | 'taken') => {
            const pending = agent.pending as ChatMessage[]
            if (state === 'queued') pending.push(message)
            else {
                const index = pending.findIndex(item => item.id === message.id)
                assert.notEqual(index, -1, 'only pending messages can be taken or dropped')
                pending.splice(index, 1)
            }
            return emit('chatluna/agent-input', { agent, message, state })
        },
        begin: (agent: Agent, input: number | ChatMessage[]) => open('agent/before-turn', agent, agent.session.lastTurn, input),
        request: async (agent: Agent, history: readonly ChatMessage[] = [], attempt = 1) => {
            const messages = Object.freeze([...history])
            const appended: ChatMessage[] = []
            await emit('agent/before-request', {
                agent, messages, attempt, signal: new AbortController().signal,
                append: (...items: ChatMessage[]) => appended.push(...items)
            })
            return [...messages, ...appended]
        },
        send: (ids: number[], turn = 1, originPreset = presetId, routeId = 'route') => emit('send', {
            routeId,
            chatSent: { own: true, reply: { conversationKey: framework.conversationKey, sessionId, presetId: originPreset, turn, main: true },
                messageIds: ids.map(id => 'm-' + id) }
        }),
        observed: async (id: number, text: string, overrides: Parameters<typeof historyMessage>[2] = {}) => {
            const message = historyMessage(id, text, overrides)
            framework.messages.push(message)
            emit('chatluna/observed', { conversationKey: framework.conversationKey, sessionId, message })
            await settle()
        },
        turn: async (target: Agent, reason: TurnReason = 'completed') => { emit('chatluna/agent-turn', { agent: target, reason }); await settle() },
        switch: (nextPreset: string) => {
            const previous = { sessionId, presetId: headPresetId }
            presetId = nextPreset
            headPresetId = nextPreset
            emit('chatluna/conversation-change', {
                conversationKey: framework.conversationKey, previous, current: { sessionId, presetId },
                reason: 'preset'
            })
        },
        setProfile: (text: string) => { profileText = text },
        setSnapshot: (text: string) => { snapshotText = text },
        setHeadPreset: (value: string | undefined) => { headPresetId = value },
        setDrain: (gate: Promise<unknown>) => { drainGate = gate }
    }
}

it('uses the waking route when two channels sharing a custom key reuse a platform message id', async () => {
    const h = createHarness({ conversationKey: 'custom:test', rules: { enableConversationIsolation: true } })
    const agent = h.agent()
    h.framework.messages.push(
        historyMessage(1, '乙群上一条', { cid: 'channel:B', routeId: 'B' }),
        historyMessage(2, '乙群唤醒', { cid: 'channel:B', routeId: 'B', platformMessageId: 'same' }),
        historyMessage(3, '甲群稍后的消息', { cid: 'channel:A', routeId: 'A', platformMessageId: 'same' })
    )
    await h.begin(agent, [ChatMessage.user('乙群唤醒', {
        source: { kind: 'user', routeId: 'B' }, meta: { externalId: 'same' }
    })])
    assert.equal(h.hooks.contextForTurn(agent)?.routeId, 'B')
    await h.send([4], 1, undefined, 'B')
    await h.observed(4, '甲群同号回执', { self: true, routeId: 'A', cid: 'channel:A' })
    await h.observed(4, '乙群答复', { self: true, routeId: 'B', cid: 'channel:B' })
    await h.turn(agent)
    assert.deepEqual(h.recalls[0].history.map(row => row.contentLines), [['乙群上一条'], ['乙群唤醒'], ['乙群答复']])
})

it('injects the current group name with the snapshot when profiles are disabled', async () => {
    await withLivingMemoryRepository(async (_, repository) => {
        await repository.registerSpeakers('preset-1', [testSpeaker('统一名', 'user-1')])
        const h = createHarness({
            roster: repository.userProfiles,
            rules: { enableUserProfileInjection: false, enableSnapshotInjection: true }
        })
        await h.observed(1, '问', { name: '群内小名' })
        h.setSnapshot('统一名喜欢红茶')
        const agent = h.agent()
        await h.begin(agent, [h.user(1)])
        const messages = await h.request(agent)
        assert.match(injectionBody(messages.at(-1)!.content), /<users>[\s\S]*群内小名#user-1.*统一名[\s\S]*<memory>/)
        assert.equal(h.profiles.length, 0)
    })
})

it('refreshes the snapshot and profile bodies after a tool and on retry without changing history', async () => {
    const h = createHarness({ rules: { enableUserProfileInjection: true } })
    await h.observed(1, '问')
    h.setSnapshot('用户喜欢红茶')
    const agent = h.agent()
    const user = h.user(1)
    await h.begin(agent, [user])
    const history = [user]
    const first = await h.request(agent, history)
    await h.dispatch(agent, 1, first)
    await h.dispatch(agent, 1, first, first.map(({ role, content }) => ({ role, content: structuredClone(content) })))
    assert.deepEqual(first.slice(0, -1), [user])
    const snapshot = first[1]
    assert.equal(injectionBody(snapshot.content), '<memory>\n- 用户喜欢红茶\n</memory>\n\n<users_profile>\n测试画像\n</users_profile>')

    h.setSnapshot('更新后的第一条\r\n\n  第二条  ')
    h.setProfile('更新后的画像')
    const callId = CallId('call-1')
    const toolCall = ChatMessage.assistant([{ type: 'tool-call', toolCallId: callId, toolName: 'lookup', input: {} }], model)
    const toolResult = ChatMessage.tool(callId, 'lookup', { type: 'text', value: '查询结果' })
    const afterTool = [user, toolCall, toolResult]
    const second = await h.request(agent, afterTool)
    await h.dispatch(agent, 1, second)
    assert.deepEqual(second.slice(0, -1), afterTool)
    assert.equal(injectionBody(second.at(-1)!.content), '<memory>\n- 更新后的第一条\n- 第二条\n</memory>\n\n<users_profile>\n更新后的画像\n</users_profile>')
    h.setProfile('')
    const retry = await h.request(agent, afterTool, 2)
    await h.dispatch(agent, 1, retry)
    assert.equal(injectionBody(retry.at(-1)!.content), '<memory>\n- 更新后的第一条\n- 第二条\n</memory>')
    h.setSnapshot('')
    const empty = await h.request(agent, afterTool)
    assert.deepEqual(empty, afterTool)
    await h.dispatch(agent, 1, empty)
    assert.equal(h.profiles.length, 4)
    await h.turn(agent)
    assert.deepEqual(h.records, [{
        anchor: { sessionId: 'session-1', turn: 1 }, info: { title: '记忆注入' },
        end: { status: 'ok', summary: [
            '会话独立快照',
            '第 1–2 次请求\n' + injectionBody(snapshot.content),
            '第 3 次请求\n' + injectionBody(second.at(-1)!.content),
            '第 4 次请求\n' + injectionBody(retry.at(-1)!.content) + '\n\n用户画像：无',
            '第 5 次请求\n无'
        ].join('\n\n') }
    }])
})

it('serves the last ready snapshot while a post-reply recall is still running', async () => {
    const gate = Promise.withResolvers<string>()
    const h = createHarness({ recallResult: gate.promise })
    h.setSnapshot('old')
    await h.observed(1, 'question')
    const agent = h.agent()
    await h.begin(agent, 1)
    await h.send([2])
    await h.observed(2, 'answer', { self: true })
    await h.turn(agent)

    await h.observed(3, 'quick follow-up')
    await h.engineTurn(agent, 2, 3)
    const [old] = await h.request(agent)
    assert.equal(injectionBody(old.content), '<memory>\n- old\n</memory>')
    gate.resolve('updated')
    await waitFor(() => !!h.records[0].end, 'recall finished')
    assert.equal(injectionBody((await h.request(agent))[0].content), '<memory>\n- updated\n</memory>')
    await h.turn(agent)
    await h.observed(4, 'next question')
    await h.engineTurn(agent, 3, 4)
    const [updated] = await h.request(agent)
    assert.equal(injectionBody(updated.content), '<memory>\n- updated\n</memory>')
})

it('resets every preset switch including A to B to A and ignores late old-preset replies', async () => {
    const harness = createHarness()
    await harness.observed(10, 'A')
    const oldAgent = harness.agent()
    await harness.begin(oldAgent, 10)
    harness.switch('preset-2')
    await harness.observed(30, 'B')
    await harness.begin(harness.agent(), 30)
    harness.switch('preset-1')
    await harness.observed(50, 'new A')
    const currentAgent = harness.agent(3)
    await harness.begin(currentAgent, 50)
    await harness.turn(oldAgent)
    assert.equal(harness.extractions.length, 0)
    harness.send([60], 1, 'preset-2')
    await harness.observed(60, 'late B reply', { self: true })
    harness.send([65], 1) // 切回 A 前的同名预设，仍属于旧轮。
    await harness.observed(65, 'late old A reply', { self: true })
    harness.send([70], 3)
    await harness.observed(70, 'new A reply', { self: true })
    await harness.turn(currentAgent)
    assert.equal(harness.extractions[0].boundary, 1)
    assert.equal(harness.extractions[0].scope.presetId, 'preset-1')
    assert.equal(harness.cleared.length, 2)
})

it('waits for full rendering and history commit before recall and extraction', async () => {
    const harness = createHarness({ rules: { recallHistoryMessages: 2 } })
    let release!: () => void
    harness.setDrain(new Promise<void>((resolve) => { release = resolve }))
    await harness.observed(10, 'question')
    const agent = harness.agent()
    await harness.begin(agent, 10)
    await harness.turn(agent)
    harness.send([20], 1)
    await harness.observed(20, 'first split reply', { self: true })
    assert.equal(harness.extractions.length, 0)
    harness.send([30], 1)
    await harness.observed(30, 'second split reply', { self: true })
    Object.assign(agent.session, { lastTurn: 2 })
    await harness.observed(40, 'next question')
    await harness.begin(agent, 40)
    harness.send([50], 2)
    await harness.observed(50, 'next turn partial reply', { self: true })
    assert.equal(harness.recalls.length, 0)
    release()
    await settle()
    assert.deepEqual(harness.order, ['drain', 'extract'])
    assert.equal(harness.extractions[0].eligible, 2)
    assert.deepEqual(harness.recalls.map(call => call.history.map(m => m.contentLines)), [
        [['first split reply'], ['second split reply']]
    ])
})

it('waits for observation after drain and counts a multi-ID send only once', async () => {
    const harness = createHarness({ overheard: true })
    await harness.observed(10, 'question')
    const agent = harness.agent()
    await harness.begin(agent, 10)
    harness.send([20, 21])
    await harness.turn(agent)
    assert.equal(harness.recalls.length, 0)
    await harness.observed(20, 'reply', { self: true })
    await harness.observed(21, 'reply', { self: true })
    assert.deepEqual(harness.extractions.map(x => x.eligible), [0, 1])
    assert.deepEqual(harness.recalls.map(x => x.position), [1])
})

const foldedChat = (id: number, sender: string, wake?: { by: string; reason: string; direct?: true }) =>
    ChatMessage.user('chat', { meta: { externalId: 'm-' + id, sender: { id: sender }, ...(wake && { wake }) } })
const direct = { by: 'chat', reason: 'at-me', direct: true } as const

it('freezes Alice’s triggering window on enqueue across folded inputs, buffer rollover and model steps', async () => {
    const h = createHarness({ rules: {
        enableUserProfileInjection: true, enableConversationIsolation: true, recallHistoryMessages: 2
    } })
    h.setHeadPreset(undefined)
    await h.observed(0, 'earlier', { userId: 'dave' })
    await h.observed(1, 'question', { userId: 'alice' })
    const a = h.agent(1, 'test-engine')
    const firstInput = absorb(undefined, foldedChat(1, 'alice', direct), 1)
    // 入队通知是同步的，排队等待开轮期间原记录可以滚出缓冲。
    const queued = h.input(a, firstInput, 'queued')
    h.framework.messages.splice(0, 2)
    await queued
    await settle()
    await h.observed(2, 'same batch', { userId: 'bob' })
    const batch = absorb(firstInput, foldedChat(2, 'bob', direct), 2)
    // 框架合批时先丢弃旧信封，再把含两条消息的新信封入队。
    await Promise.all([h.input(a, firstInput, 'dropped'), h.input(a, batch, 'queued')])
    await h.input(a, batch, 'taken')
    await h.engineTurn(a, 1, [batch])
    assert.equal(h.hooks.contextForTurn(a)?.settings.enableConversationIsolation, true)

    await h.observed(3, 'queued next', { userId: 'alice' })
    const first = await h.request(a, [batch])
    assert.equal(injectionBody(first.at(-1)!.content), '<users_profile>\n测试画像\n</users_profile>')
    assert.equal(injectionBody((await h.request(a)).at(-1)!.content), injectionBody(first.at(-1)!.content))
    const participants = ['dave', 'alice', 'bob'].map(id => createSpeakerKey('onebot', id))
    assert.deepEqual(h.profiles, [participants, participants])

    // Bob 留在频道历史中，下次有真实触发时可进入该轮窗口。
    await h.engineTurn(a, 2, 3)
    await h.request(a)
    assert.deepEqual(h.profiles.at(-1), ['bob', 'alice'].map(id => createSpeakerKey('onebot', id)))
    assert.equal(h.recalls.length, 0)
    h.switch('preset-2')
    assert.equal(h.hooks.contextForTurn(a), undefined)
    const nextInput = h.user(3)
    assert.deepEqual(await h.request(a, [nextInput]), [nextInput])
})

it('keeps a pending recall on its original turn while later turns exceed the interval', async () => {
    const gate = Promise.withResolvers<null>()
    const h = createHarness({ recallInterval: 3, recallResult: gate.promise })
    for (const turn of [1, 2, 3]) {
        const agent = h.agent(turn)
        await h.observed(turn * 2, 'question')
        await h.begin(agent, turn * 2)
        await h.send([turn * 2 + 1], turn)
        await h.observed(turn * 2 + 1, 'reply', { self: true })
        await h.turn(agent)
    }
    assert.deepEqual(h.records.map(row => row.end?.status), [undefined, 'skipped', 'skipped'])
    gate.resolve(null)
    await waitFor(() => !!h.records[0].end, 'recall finished')
    assert.deepEqual(h.records[0].anchor, { sessionId: 'session-1', turn: 1 })
    assert.equal(h.records[0].end?.status, 'ok')
    assert.equal(h.records.length, 3)
})
