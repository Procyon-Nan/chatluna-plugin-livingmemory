import { activePresetOf, isCustomConversation, type RouteSettings } from '../routing.ts'
import type { Context, Disposable } from 'cordis'
import type { Agent } from '@chatluna/agent'
import { partitionSendElements, type ObservedEvent } from '@chatluna/chat-observer'
import type { ChatSentEvent } from '@chatluna/chat'
import { h } from '@satorijs/core'
import type { RunAnchor } from '@chatluna/conversations'
import { ChatMessage, type ChatMessageMeta } from '@chatluna/message'
import { InjectionTrace, type InjectionSection } from './injection_trace.ts'
import { createSpeakerKey } from './memory/speaker_identity.ts'
import { formatTranscriptHeader } from './transcript/header.ts'
import { toHistoryTranscriptMessages } from './chat_history.ts'
import type { ChatHistoryScope, LivingMemoryChatHistory } from './chat_history.ts'
import { resolvePresetAssistantLabel, snapshotScopeOf, type QueueExtractionOptions } from './memory/helpers.ts'
import type { LivingMemoryRecallCoordinator } from './workflows/recall/coordinator.ts'
import type { LivingMemoryExtractionCoordinator } from './workflows/extraction/coordinator.ts'
import type { LivingMemoryUserProfileService } from './user_profile.ts'
import type { SnapshotScope, TurnSpeaker } from '../contracts/memory.ts'
import type { SnapshotRepository } from '../contracts/workflows.ts'

interface LivingMemoryConversationHooksOptions {
    history: LivingMemoryChatHistory
    recall: LivingMemoryRecallCoordinator
    extraction: LivingMemoryExtractionCoordinator
    userProfiles: Pick<LivingMemoryUserProfileService, 'renderForSpeakers'>
    repository: Pick<SnapshotRepository, 'getSnapshot'>
    settingsOf: (key: string, location?: Agent['options']['location'], routeId?: string, noticeSessionId?: string) => RouteSettings
}

/** 只保存消费边界；聊天正文始终从框架读取。 */
interface ConversationState {
    scope: ChatHistoryScope
    boundary: number
    deliveries: Map<number, Delivery>
}

interface Delivery {
    anchor: Extract<RunAnchor, { turn: number }>
    settings: RouteSettings
    routeId: string | undefined
    // 同一 ID 重复上报时，Observer 只在首次写入历史时通知。
    sentIds: Set<string>
    pendingIds: Set<string>
    lastReply?: { id: string; routeId: string; position?: number | undefined }
    extractionEnd?: { position: number; routeId: string }
    drained: boolean
}

interface CapturedWindow {
    readonly settings: RouteSettings
    readonly speakers: Map<string, TurnSpeaker>
    readonly routeId: string | undefined
    readonly position: number | undefined
    readonly presetId: string | undefined
    readonly revision: { contextStart: number } | undefined
}

interface RunningTurn {
    number: number
    routeId: string | undefined
    state: ConversationState
    settings: RouteSettings
    speakers: Map<string, TurnSpeaker>
    beforeWakeIds: Set<string>
    snapshotScope: SnapshotScope | undefined
    trace: InjectionTrace | undefined
}

export class LivingMemoryConversationHooks {
    private readonly disposables: (() => void)[] = []
    private readonly conversations = new Map<string, ConversationState>()
    private readonly revisions = new Map<string, { contextStart: number }>()
    private readonly turns = new WeakMap<object, RunningTurn>()
    private readonly queued = new WeakMap<Wake, CapturedWindow>()
    private active = false

    constructor(
        private readonly ctx: Context,
        private readonly options: LivingMemoryConversationHooksOptions
    ) {}

    register(): Disposable {
        this.active = true
        this.disposables.push(this.ctx.on('chatluna/agent-input', ({ agent, state, message }) => {
            if (state === 'queued') return this.onInputQueued(agent, message)
        }))
        this.disposables.push(this.ctx.on('chatluna/engine-turn', ({ agent, turn, input }) => this.beginTurn(agent, turn, input)))
        this.disposables.push(this.ctx.on('agent/before-turn', ({ agent, turn, input }) => {
            if (agent.options.engine === undefined) return this.beginTurn(agent, turn, input)
        }))
        this.disposables.push(this.ctx.on('agent/before-request', async request => {
            const turn = this.turns.get(request.agent)
            if (!turn?.trace) return
            delete turn.trace.prepared
            if (!this.isCurrent(turn)) return
            if (turn.settings.enableUserProfileInjection) this.collectTurnSpeakers(request.agent, turn)
            const sections = await this.renderInjection(turn)
            const text = sections.map(section => section.text).filter(Boolean).join('\n\n')
            if (!text || request.signal.aborted || this.turns.get(request.agent) !== turn || !this.isCurrent(turn)) return
            const notice = ChatMessage.notice('chatluna:livingmemory', text)
            request.append(notice)
            turn.trace.prepared = { notice, sections }
        }))
        this.disposables.push(this.ctx.on('chatluna/agent-dispatch', event => {
            const running = this.turns.get(event.agent)
            if (running?.number === event.turn) running.trace?.onDispatch(event)
        }))
        this.disposables.push(this.ctx.on('chatluna/engine-preset', ({ agent, presetId }) => {
            const key = agent.options.conversationKey
            if (key !== undefined) this.changeScope(key, String(agent.session.id), presetId, false)
        }))
        this.disposables.push(this.ctx.on('chatluna/conversation-change', (event) => {
            if (event.reason === 'create' && !this.conversations.has(event.conversationKey)) return
            this.changeScope(event.conversationKey, String(event.current.sessionId), event.current.presetId,
                event.previous !== undefined && event.current.sessionId !== event.previous.sessionId)
        }))
        this.disposables.push(this.ctx.on('chatluna/observed', (event) => {
            if (!this.active || event.message.backfilled) return
            const work = event.message.self ? this.onObservedReply(event) : this.onObservedChat(event)
            void work.catch(error => this.logScheduleError(event.conversationKey, error))
        }))
        this.disposables.push(this.ctx.on('chat/sent', event => this.onSent(event)))
        this.disposables.push(this.ctx.on('chatluna/agent-turn', ({ agent, reason }) => {
            const running = this.turns.get(agent)
            this.turns.delete(agent)
            if (!running) return
            void running.trace?.finish(this.ctx.conversations, { sessionId: agent.session.id, turn: running.number }, running.snapshotScope)
            if (!this.isCurrent(running)) return
            const { state } = running
            void this.finishTurn(state, running.number, reason === 'completed').catch((error) =>
                this.logScheduleError(state.scope.conversationId, error))
        }))
        return () => {
            this.active = false
            for (const dispose of this.disposables.splice(0)) dispose()
            this.conversations.clear()
            this.revisions.clear()
        }
    }

    contextForTurn(agent: object) {
        const turn = this.turns.get(agent)
        if (turn && this.isCurrent(turn)) {
            return { settings: turn.settings, routeId: turn.routeId, presetId: turn.state.scope.presetId }
        }
    }

    private isCurrent({ state }: RunningTurn) {
        return this.active && this.conversations.get(state.scope.conversationId) === state
    }

    private onInputQueued(agent: Agent, message: ChatMessage) {
        const key = agent.options.conversationKey
        if (key === undefined) return
        const trigger = [...turnInputs(message)].find(input => input.wake)
        // 合批可以替换外层消息，原始 wake 保持不变。
        if (!trigger?.wake || this.queued.has(trigger.wake)) return
        this.queued.set(trigger.wake, this.captureWindow(agent, key, trigger))
    }

    private captureWindow(agent: Agent, key: string, trigger: TurnTrigger | undefined): CapturedWindow {
        const revision = this.revisions.get(key)
        const observed = trigger?.kind === 'chat' ? this.options.history.locateUser(key, trigger, revision?.contextStart) : undefined
        const position = trigger?.kind === 'notice' ? this.options.history.lastPosition(key) : observed?.position
        const routeId = trigger?.kind === 'chat' ? (observed?.routeId ?? trigger.routeId) : agent.options.location?.route
        const noticeSessionId = trigger?.kind === 'notice' ? String(agent.session.id) : undefined
        const settings = this.options.settingsOf(key, agent.options.location, routeId, noticeSessionId)
        const speakers = new Map<string, TurnSpeaker>()
        if (settings.enableUserProfileInjection && position !== undefined && (!isCustomConversation(key) || routeId)) {
            for (const row of this.recentChat(key, settings, position, routeId)) {
                if (row.role === 'user' && row.userId !== undefined) {
                    speakers.set(createSpeakerKey(row.platform, row.userId), { name: row.name, userId: row.userId })
                }
            }
        }
        const presetId = activePresetOf(this.ctx, agent)
        return { speakers, settings, position, presetId, revision, routeId }
    }

    private recentChat(key: string, settings: RouteSettings, through: number, routeId?: string) {
        const isolatedRoute = isCustomConversation(key) && settings.enableConversationIsolation ? routeId : undefined
        return this.options.history.recent({ conversationId: key }, settings.recallHistoryMessages,
            through, this.revisions.get(key)?.contextStart, isolatedRoute)
    }

    private async beginTurn(agent: Agent, turn: number, messages: readonly ChatMessage[]) {
        if (this.turns.get(agent)?.number === turn) return
        this.turns.delete(agent)
        const key = agent.options.conversationKey
        if (key === undefined) return
        try {
            const opening = messages.flatMap(message => [...turnInputs(message)])
            const wakeIndex = Math.max(0, opening.findIndex(input => input.wake))
            const trigger = opening[wakeIndex]
            const queued = trigger?.wake && this.queued.get(trigger.wake)
            const window = queued ?? this.captureWindow(agent, key, trigger)
            const head = await this.ctx.conversations.current(key)
            if (!head || String(head.sessionId) !== String(agent.session.id)) return
            if (!this.active || this.revisions.get(key) !== window.revision) return

            const presetId = activePresetOf(this.ctx, agent, head.presetId)
            if (!presetId || (window.presetId !== undefined && presetId !== window.presetId)) return
            if (head.presetId && head.presetId !== presetId && this.conversations.get(key)?.scope.presetId !== presetId) return

            const { settings, position, routeId, speakers } = window
            const boundary = position === undefined ? this.options.history.lastPosition(key) : position - 1
            const state = this.stateOf(key, String(head.sessionId), presetId, boundary)
            // 框架会把唤醒前的旁听消息并入首批输入；这些发言人的画像只由唤醒窗口决定。
            const beforeWakeIds = new Set(opening.slice(0, wakeIndex).map(input => input.id))
            const snapshotScope = settings.enableSnapshotInjection ? snapshotScopeOf(state.scope, settings) : undefined
            const trace = snapshotScope || settings.enableUserProfileInjection ? new InjectionTrace() : undefined
            this.turns.set(agent, { state, settings, speakers, beforeWakeIds, routeId, number: turn, snapshotScope, trace })
            state.deliveries.set(turn, {
                anchor: { sessionId: head.sessionId, turn },
                settings, routeId, sentIds: new Set(), pendingIds: new Set(), drained: false
            })
        } catch (error) {
            this.ctx.logger.warn(`准备本轮记忆上下文失败，${key} %o`, error)
        }
    }

    private collectTurnSpeakers(agent: Agent, turn: RunningTurn) {
        const { scope } = turn.state
        const custom = isCustomConversation(scope.conversationId)
        if (custom && !turn.routeId) return
        // 读取已进入本轮的结构化输入。请求视图中的合批消息已被框架转成文本。
        const messages = agent.session.messages()
        const start = messages.findLastIndex(message => message.meta?.turn !== undefined && message.meta.turn < turn.number) + 1
        for (let index = start; index < messages.length; index++) {
            const message = messages[index]
            if (message.meta?.turn !== turn.number) continue
            for (const input of turnInputs(message)) {
                if (input.kind !== 'chat' || !input.userId || turn.beforeWakeIds.has(input.id)) continue
                if (custom && turn.settings.enableConversationIsolation && input.routeId !== turn.routeId) continue
                const platform = input.platform ?? scope.platform
                if (!platform) continue
                const key = createSpeakerKey(platform, input.userId)
                turn.speakers.set(key, { userId: input.userId, name: input.name ?? turn.speakers.get(key)?.name })
            }
        }
    }

    private async renderInjection({ state, speakers, settings, snapshotScope }: RunningTurn) {
        const { scope } = state
        const sections: InjectionSection[] = []
        if (snapshotScope) {
            const snapshot = await this.options.repository.getSnapshot(snapshotScope)
            const lines = (snapshot ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
            sections.push({ label: '记忆快照', text: lines.length ? `<memory>\n${lines.map(line => `- ${line}`).join('\n')}\n</memory>` : '' })
        }
        if (settings.enableUserProfileInjection) {
            const profiles = await this.options.userProfiles.renderForSpeakers(scope.presetId, speakers)
            sections.push({ label: '用户画像', text: profiles ? `<users_profile>\n${profiles}\n</users_profile>` : '' })
        }
        return sections
    }

    private changeScope(key: string, sessionId: string, presetId: string | undefined, sessionChanged: boolean) {
        const existing = this.conversations.get(key)
        if (!sessionChanged && existing?.scope.sessionId === sessionId && existing.scope.presetId === presetId) return
        const boundary = this.options.history.lastPosition(key)
        // 首次确定预设时保留已入队的发言人；切换或清除已有归属时才使窗口失效。
        if (existing || sessionChanged || presetId === undefined) this.reset(key, sessionChanged ? boundary : undefined)
        if (presetId !== undefined) this.stateOf(key, sessionId, presetId, boundary)
    }

    resetPreset(presetId: string) {
        for (const [key, state] of this.conversations) {
            if (state.scope.presetId === presetId) this.reset(key, this.options.history.lastPosition(key))
        }
    }

    reset(conversationId: string, contextStart = this.revisions.get(conversationId)?.contextStart ?? -1) {
        this.revisions.set(conversationId, { contextStart })
        this.conversations.delete(conversationId)
        this.options.extraction.clearByConversation(conversationId)
        return this.options.recall.clearByConversation(conversationId)
    }

    private stateOf(key: string, sessionId: string, presetId: string, boundary: number): ConversationState {
        const scope = this.options.history.scopeOf(key, sessionId, presetId)
        scope.presetLabel = resolvePresetAssistantLabel(this.ctx, presetId)
        const existing = this.conversations.get(key)
        if (existing?.scope.sessionId === sessionId && existing.scope.presetId === presetId) {
            if (existing.scope.platform === undefined) Object.assign(existing.scope, scope)
            else existing.scope.presetLabel = scope.presetLabel
            return existing
        }
        if (existing !== undefined) this.reset(scope.conversationId)
        const state: ConversationState = { scope, boundary: Math.max(boundary, this.revisions.get(key)?.contextStart ?? -1), deliveries: new Map() }
        this.conversations.set(scope.conversationId, state)
        return state
    }

    private async onObservedChat(event: ObservedEvent) {
        const key = event.conversationKey
        const settings = this.options.settingsOf(key, undefined, event.message.routeId)
        const position = this.options.history.locate(key, event.message)
        if (position === undefined) return
        const revision = this.revisions.get(key)
        const current = await this.ctx.conversations.current(key)
        if (!this.active || this.revisions.get(key) !== revision || !current ||
            (event.sessionId !== undefined && current.sessionId !== event.sessionId)) return
        const sessionId = String(current.sessionId)
        let state = this.conversations.get(key)
        if (!state || state.scope.sessionId !== sessionId) {
            const agent = this.ctx.conversations.live(key)?.agent
            const presetId = agent?.session.id === current.sessionId
                ? activePresetOf(this.ctx, agent, current.presetId)
                : current.presetId
            if (!presetId) return
            state = this.stateOf(key, sessionId, presetId, position - 1)
        }
        if (position > state.boundary && settings.extractionIncludeOverheard) await this.queueExtraction(state, settings, position, event.message.routeId, event.message.id)
    }

    private onSent({ own, reply, record, routeId, messageIds, content }: ChatSentEvent) {
        if (!own || !reply?.main || record === false) return
        const state = this.conversations.get(reply.conversationKey)
        if (state?.scope.sessionId !== reply.sessionId || state.scope.presetId !== reply.presetId) return
        const delivery = state.deliveries.get(reply.turn)
        if (!delivery) return

        // Observer 仅在分块与 ID 一一对应时逐条写入，否则只记录首个非空 ID。
        const merged = messageIds.length > 1 && partitionSendElements(h.normalize(content)).length !== messageIds.length
        const first = merged ? messageIds.find(Boolean) : undefined
        for (const messageId of messageIds) {
            if (!messageId) continue
            const id = `${routeId}:${messageId}`
            if (delivery.sentIds.has(id)) continue
            delivery.sentIds.add(id)
            if (merged && messageId !== first) continue
            delivery.pendingIds.add(id)
            delivery.lastReply = { id, routeId }
        }
    }

    private async onObservedReply(event: ObservedEvent) {
        const key = event.conversationKey
        const state = this.conversations.get(key)
        if (!state) return
        const { id, routeId } = event.message
        for (const delivery of state.deliveries.values()) {
            if (!delivery.pendingIds.delete(id)) continue
            const position = this.options.history.locate(key, event.message, state.scope)
            if (delivery.lastReply?.id === id) delivery.lastReply.position = position
            // 提取消费历史中的所有回复段，包括在最后一段之后才写入历史的回执。
            if (position !== undefined && (!delivery.extractionEnd || position > delivery.extractionEnd.position)) {
                delivery.extractionEnd = { position, routeId }
            }
            return this.finishDeliveryIfReady(state, delivery)
        }
    }

    private async finishTurn(state: ConversationState, turn: number, completed: boolean) {
        const delivery = state.deliveries.get(turn)!
        // drain 只等待渲染器完成发送，Observer 的历史写入可以晚于它。
        await this.ctx.chat.drain(state.scope.sessionId)
        if (this.conversations.get(state.scope.conversationId) !== state) return
        // 未进入 observer 的发送不生成正文。下一轮交付完成后释放旧轮未匹配的 ID。
        for (const [previous, item] of state.deliveries) {
            if (previous < turn && item.drained) state.deliveries.delete(previous)
        }
        if (!completed) {
            state.deliveries.delete(turn)
            return
        }
        delivery.drained = true
        await this.finishDeliveryIfReady(state, delivery)
    }

    private async finishDeliveryIfReady(state: ConversationState, delivery: Delivery) {
        if (!delivery.drained || delivery.pendingIds.size > 0) return
        const { anchor, settings, extractionEnd } = delivery
        state.deliveries.delete(anchor.turn)
        if (!extractionEnd) return
        await Promise.all([
            this.queueRecall(state, delivery),
            this.queueExtraction(state, settings, extractionEnd.position, extractionEnd.routeId, anchor)
        ])
    }

    private async queueRecall(state: ConversationState, delivery: Delivery) {
        const { lastReply } = delivery
        if (lastReply?.position === undefined || lastReply.position <= state.boundary) return
        const { position, routeId } = lastReply
        const { scope } = state
        const key = scope.conversationId
        const settings = isCustomConversation(key) && delivery.routeId !== routeId
            ? this.options.settingsOf(key, undefined, routeId)
            : delivery.settings
        if (settings.recallIntervalMessages === 0) return
        const rows = this.recentChat(key, settings, position, routeId)
        if (rows.at(-1)?.position !== position) return
        const history = toHistoryTranscriptMessages(scope, rows)
        await this.options.recall.queue(settings, scope, history, position, {
            routeId,
            record: title => this.ctx.conversations.record(delivery.anchor, { title })
        })
    }

    private async queueExtraction(
        state: ConversationState,
        settings: RouteSettings,
        eligiblePosition: number,
        routeId: string,
        trigger: RunAnchor | string
    ) {
        if (settings.extractionWindowMessages === 0) return
        await this.options.extraction.queue(state.scope, {
            trigger: this.extractionTrigger(state.scope, trigger),
            routeId: isCustomConversation(state.scope.conversationId) ? routeId : undefined,
            includeOverheard: settings.extractionIncludeOverheard,
            windowMessages: settings.extractionWindowMessages,
            enableAutoDream: settings.enableAutoDream,
            formatTranscriptHeader: entries => formatTranscriptHeader(this.ctx, entries)
        }, state.boundary, eligiblePosition)
    }

    private extractionTrigger(scope: ChatHistoryScope, trigger: RunAnchor | string): QueueExtractionOptions['trigger'] {
        const conversations = this.ctx.conversations
        if (typeof trigger !== 'string') {
            return { observed: false, record: info => conversations.record(trigger, info) }
        }

        // 旁听只在实际提取时写入锚点。提取和后续整理共用它，不等待会话日志写入。
        let pending: Promise<RunAnchor> | undefined
        return {
            observed: true,
            record: info => {
                pending ??= conversations.anchor(scope.conversationId, { observed: trigger })
                const run = pending.then(anchor => {
                    if (anchor.sessionId === scope.sessionId) return conversations.record(anchor, info)
                }).catch(error => this.logScheduleError(scope.conversationId, error))
                return {
                    call: input => run.then(trace => trace?.call(input)),
                    result: (id, result) => run.then(trace => trace?.result(id, result)),
                    end: result => run.then(trace => trace?.end(result))
                }
            }
        }
    }

    private logScheduleError(conversationId: string, error: unknown) {
        this.ctx.logger.warn(`记忆任务调度失败，会话 ${conversationId} %o`, error)
    }
}

type Wake = NonNullable<ChatMessageMeta['wake']>
type TurnTrigger =
    | { kind: 'notice'; id: string; wake: Wake }
    | {
        kind: 'chat'
        id: string
        externalId: string | undefined
        routeId: string | undefined
        platform: string | undefined
        userId: string | undefined
        name: string | undefined
        wake: Wake | undefined
    }

/** 合批后仍按原消息的 ID 和唤醒标记确定历史截止位置。 */
function* turnInputs(message: ChatMessage): Iterable<TurnTrigger> {
    const { form, meta, source } = message
    if (form === 'notice') {
        if (meta?.wake) yield { kind: 'notice', id: message.id, wake: meta.wake }
        return
    }
    if (message.role !== 'user' || source.kind !== 'user' || form === 'snapshot') return
    if (meta && 'backfill' in meta && meta.backfill) return

    const envelopes = (meta?.raw ?? message.content).filter(block => block.type === 'envelope')
    if (!envelopes.length) {
        if (source.routeId !== undefined || meta?.externalId !== undefined) {
            yield { kind: 'chat', id: String(message.id), externalId: meta?.externalId, routeId: source.routeId,
                platform: meta?.principal?.platform, name: meta?.sender?.name, userId: meta?.sender?.id ?? meta?.principal?.user, wake: meta?.wake }
        }
        return
    }

    for (const { kind, id, externalId, routeId, sender, principal, wake } of envelopes) {
        if (kind === 'notice') {
            if (wake) yield { kind, id, wake }
        } else if (!sender?.self) {
            yield { kind: 'chat', id, externalId, routeId: routeId ?? principal?.route,
                platform: principal?.platform, name: sender?.name, userId: sender?.id ?? principal?.user, wake }
        }
    }
}
