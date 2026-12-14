import type { PluginRun } from '@chatluna/conversations'
import type { MemoryEntryRecord, MemorySpeaker } from '../../../contracts/memory.ts'
import { toError } from '../../shared/utils.ts'
import { planExtractionChunks } from './chunks.ts'
import { PresetTasks } from '../preset_tasks.ts'
import type { LivingMemoryExtractor } from './extractor.ts'
import type { LivingMemoryMessageFormatter } from '../../transcript/message_formatter.ts'
import { type ExtractionRecorder, type QueueExtractionOptions, memorySourceId, scopeKey } from '../../memory/helpers.ts'
import type { ExtractionMemoryWriter } from '../../../contracts/workflows.ts'
import type {
    LivingMemoryTranscriptMessage,
    PresetPersonaResolver
} from '../../../contracts/memory.ts'
import { formatLogScope, type LivingMemoryLogger } from '../../logging/logger.ts'
import { toHistoryTranscriptMessages } from '../../chat_history.ts'
import type { ChatHistoryEntry, ChatHistoryScope, LivingMemoryChatHistory } from '../../chat_history.ts'

type ExtractionFormatter = Pick<
    LivingMemoryMessageFormatter,
    'toExtractionPayload'
>
type ExtractionModel = Pick<LivingMemoryExtractor, 'extract'>

/** 提取排干所需的消息日志读取面。 */
export type ExtractionMessageLog = Pick<LivingMemoryChatHistory, 'after' | 'head'>

interface ExtractionScopeState {
    scope: ChatHistoryScope
    options: QueueExtractionOptions
    /** 上次处理块的位置；首次调用不传边界时从框架当前历史末尾开始。 */
    initialPosition?: Promise<number>
    cursorPosition: number
    /** 本次已完成交付的历史上界，不能读取下一轮尚未发送完整的回复。 */
    eligiblePosition: number
    requested: boolean
    /** 失败后保持同一批正文，后续新消息属于下一批。 */
    chunk?: {
        entries: ChatHistoryEntry[]
        scope: ChatHistoryScope
        options: QueueExtractionOptions
    }
    /** 当前块连续失败次数；达到上限后放弃该块（推进游标、续排后续块）。 */
    failStreak: number
    lastReported?: QueueExtractionOptions
}

const EXTRACTION_FAIL_STREAK_LIMIT = 3

export class LivingMemoryExtractionCoordinator {
    readonly tasks = new PresetTasks()
    private readonly stateByScope = new Map<string, ExtractionScopeState>()
    private readonly runningScopeKeys = new Set<string>()
    constructor(
        private readonly messageLog: ExtractionMessageLog,
        private readonly memoryWriter: ExtractionMemoryWriter,
        private readonly formatter: ExtractionFormatter,
        private readonly extractor: ExtractionModel,
        private readonly presetPersona: PresetPersonaResolver,
        private readonly logger: LivingMemoryLogger,
        private readonly onExtracted: (
            presetId: string,
            memoryIds: string[],
            speakerKeys: string[],
            enableAutoDream: boolean,
            record: ExtractionRecorder
        ) => void
    ) {}

    async queue(
        scope: ChatHistoryScope,
        options: QueueExtractionOptions,
        initialPosition?: number,
        eligiblePosition?: number
    ) {
        if (options.windowMessages === 0) return
        if (this.tasks.blocked(scope.presetId)) return

        const key = scopeKey(scope, options.routeId)
        const state: ExtractionScopeState = this.stateByScope.get(key) ?? {
            scope,
            options,
            cursorPosition: -1,
            eligiblePosition: -1,
            requested: false,
            initialPosition: initialPosition === undefined
                ? this.messageLog.head(scope)
                : Promise.resolve(initialPosition),
            failStreak: 0
        }
        this.stateByScope.set(key, state)
        if (state.initialPosition !== undefined) {
            try {
                state.cursorPosition = await state.initialPosition
                delete state.initialPosition
            } catch (error) {
                if (this.stateByScope.get(key) === state) this.stateByScope.delete(key)
                throw error
            }
        }
        const head = eligiblePosition ?? await this.messageLog.head(scope)
        if (this.tasks.blocked(scope.presetId) || this.stateByScope.get(key) !== state) return
        if (head < state.eligiblePosition) return
        state.eligiblePosition = head
        state.requested = true
        state.scope = scope
        state.options = options
        this.schedule(key, state)
    }

    private schedule(key: string, state: ExtractionScopeState) {
        const { scope } = state
        if (this.runningScopeKeys.has(key)) {
            this.logger.diagnosticSummary(() => ({
                event: '等待记忆提取',
                detail: `${formatLogScope(scope)}; 当前任务运行中`
            }))
            return
        }
        state.requested = false

        const runLogger = this.logger.with({ ...scope })
        void this.tasks.run(scope.presetId, signal => this.drain(key, state, scope, runLogger, signal).catch(
            (error) => {
                if (signal.aborted) {
                    runLogger.summary(
                        '记忆提取已取消',
                        (fields) => formatLogScope(fields)
                    )
                    return
                }
                runLogger.summary(
                    '记忆提取失败',
                    (fields) => formatLogScope(fields),
                    'warn',
                    error
                )
            }
        ))
    }

    /**
     * 停止接收新触发并取消在途排干。
     *
     * 取消不推进游标：模型已经返回、尚未提交的结果由 `run()` 的
     * 提交点决定，取消信号只保证不再进入下一次提交与后续块。
     */
    async stop() {
        await this.tasks.stop('记忆提取服务正在停止。')
        this.stateByScope.clear()
    }

    clearByConversation(conversationId: string) {
        for (const key of this.stateByScope.keys()) {
            if (key.endsWith(`\n${conversationId}`)) {
                this.stateByScope.delete(key)
            }
        }
    }

    private async drain(
        key: string,
        state: ExtractionScopeState,
        scope: ChatHistoryScope,
        runLogger: LivingMemoryLogger,
        signal: AbortSignal
    ) {
        this.runningScopeKeys.add(key)

        try {
            let previous: QueueExtractionOptions | undefined
            while (true) {
                // 卸载取消：立即结束排干，不再进入下一块。
                signal.throwIfAborted()
                // 会话清理已移除或重建状态：旧游标立即失效，终止本次排干；
                // 正在执行的单次模型调用照常完成，后续消息由新状态的
                // 下一次触发接管。
                if (this.stateByScope.get(key) !== state) {
                    runLogger.diagnosticSummary(() => ({
                        event: '记忆提取停止',
                        detail: `${formatLogScope(scope)}; 原因：会话状态已清除`
                    }))
                    return
                }
                const options = state.options
                const newWindow = previous?.windowMessages !== options.windowMessages ||
                    previous.includeOverheard !== options.includeOverheard
                const drainedMore = await this.drainNextChunk(
                    state,
                    scope,
                    options,
                    runLogger,
                    newWindow,
                    signal
                )
                previous = options
                if (!drainedMore) {
                    return
                }
            }
        } finally {
            this.runningScopeKeys.delete(key)
            const pending = this.stateByScope.get(key)
            if (
                pending &&
                (pending !== state || (pending.requested && pending.failStreak === 0)) &&
                pending.initialPosition === undefined &&
                !this.tasks.blocked(scope.presetId)
            ) {
                this.schedule(key, pending)
            }
        }
    }

    /**
     * 排干下一块：无待处理块返回 false（本次排干结束）；成功提取、或连续
     * 失败达上限放弃并推进游标，返回 true（继续排后续块）；连续失败未达
     * 上限返回 false（中断本次，等待下一触发重试固定批次）。
     */
    private async drainNextChunk(
        state: ExtractionScopeState,
        scope: ChatHistoryScope,
        options: QueueExtractionOptions,
        runLogger: LivingMemoryLogger,
        firstChunk: boolean,
        signal: AbortSignal
    ): Promise<boolean> {
        if (state.chunk === undefined) {
            const entries = await this.messageLog.after(scope, state.cursorPosition, state.eligiblePosition + 1, options.routeId)
            signal.throwIfAborted()
            if (this.stateByScope.get(scopeKey(scope, options.routeId)) !== state) return false
            if ((firstChunk || options.includeOverheard) && entries.length < options.windowMessages) {
                if (!options.trigger.observed && state.lastReported !== options) {
                    const summary = `等待提取 · ${entries.length}/${options.windowMessages} 条`
                    void options.trigger.record({ title: '记忆提取 · ' + summary }).end({ status: 'skipped', summary })
                    state.lastReported = options
                }
                runLogger.diagnosticSummary(() => ({
                    event: '等待记忆提取',
                    detail: `${formatLogScope(scope)}; 消息提取阈值：${entries.length}/${options.windowMessages} 条`
                }))
                return false
            }
            const [chunk] = planExtractionChunks(entries, options.windowMessages, options.includeOverheard)
            if (chunk === undefined) return false
            state.chunk = { entries: chunk, scope, options }
        }
        const batch = state.chunk
        const chunk = batch.entries
        const messages = toHistoryTranscriptMessages(batch.scope, chunk)
        state.lastReported = batch.options
        const title = state.failStreak ? '记忆提取 · 重试 ' + state.failStreak : '记忆提取'
        const trace = batch.options.trigger.record({ title })
        let saved: MemoryEntryRecord[] = []
        try {
            if (messages.length > 0) {
                const header = await batch.options.formatTranscriptHeader(chunk)
                const result = await this.run(batch.scope, messages, header, batch.options, runLogger, signal, trace)
                if (result === false) return false
                saved = result
            } else {
                void trace.end({ status: 'skipped', summary: '本批消息转写为空' })
                runLogger.diagnosticSummary(() => ({
                    event: '跳过记忆提取',
                    detail: `${formatLogScope(scope)}; 原因：本批消息转写为空`
                }))
            }
        } catch (error) {
            if (signal.aborted) {
                void trace.end({ status: 'skipped', summary: '提取已取消' })
                throw error
            }
            const abandoned = this.handleChunkFailure(state, chunk, error, runLogger)
            const summary = abandoned ? '提取失败，已跳过本批' : '提取失败，等待下次触发重试'
            void trace.end({ status: 'error', summary, error: toError(error).message })
            return abandoned
        }

        // 落库成功即消费本批，后续任务调度失败不能重试已保存的记忆。
        state.cursorPosition = chunk[chunk.length - 1].position
        state.failStreak = 0
        delete state.chunk
        if (saved.length && !signal.aborted) {
            try {
                this.onExtracted(
                    batch.scope.presetId,
                    saved.map(entry => entry.id),
                    [...new Set(saved.flatMap(entry => entry.speakerKeys))],
                    batch.options.enableAutoDream,
                    batch.options.trigger.record
                )
            } catch (error) {
                runLogger.summary('提取后任务调度失败', fields => formatLogScope(fields), 'warn', error)
            }
        }
        return true
    }

    /**
     * 单块失败处理：连续失败未达上限时中断本次排干（返回 false），下一次
     * 触发重试同一批；达到上限时推进游标放弃该块（返回 true）
     * 以续排后续块，防止游标永久卡死。
     */
    private handleChunkFailure(
        state: ExtractionScopeState,
        chunk: readonly ChatHistoryEntry[],
        error: unknown,
        runLogger: LivingMemoryLogger
    ): boolean {
        state.failStreak += 1
        if (state.failStreak < EXTRACTION_FAIL_STREAK_LIMIT) {
            runLogger.summary(
                '记忆提取延期重试',
                (fields) =>
                    `${formatLogScope(fields)}; 连续失败：${state.failStreak} 次; 消息游标：${state.cursorPosition}`,
                'warn',
                error
            )
            return false
        }

        runLogger.summary(
            '记忆提取批次已跳过',
            (fields) =>
                `${formatLogScope(fields)}; 连续失败：${state.failStreak} 次; 消息范围：${state.cursorPosition + 1}—${chunk[chunk.length - 1].position}`,
            'warn',
            error
        )
        state.cursorPosition = chunk[chunk.length - 1].position
        state.failStreak = 0
        delete state.chunk
        return true
    }

    private async run(
        scope: ChatHistoryScope,
        messages: LivingMemoryTranscriptMessage[],
        header: string,
        options: QueueExtractionOptions,
        logger: LivingMemoryLogger,
        signal: AbortSignal,
        trace: PluginRun
    ): Promise<MemoryEntryRecord[] | false> {
        const payload = this.formatter.toExtractionPayload(messages)
        const input = `${header}\n\n${payload.input}`

        logger.diagnosticSummary(() => ({
            event: '开始记忆提取',
            detail: `${formatLogScope(scope)}; 本批消息：${payload.sourceOriginMessages.length} 条; 输入内容：${input.length} 字符`
        }))

        const presetPrompt = await this.presetPersona.resolveOrGenerateCardText(
            scope.presetId
        )
        const result = await this.extractor.extract(
            input,
            {
                presetId: scope.presetId,
                presetLabel: scope.presetLabel,
                presetPrompt,
                speakers: payload.speakers
            },
            logger,
            signal
        )
        // 模型已返回但取消已到：结果不再提交。
        signal.throwIfAborted()
        if (result.skippedReason != null) {
            const reason = result.skippedReason === 'model-not-configured' ? '提取模型未配置' : '提取模型暂不可用'
            void trace.end({ status: 'skipped', summary: reason })
            logger.diagnosticSummary(() => ({
                event: '跳过记忆提取',
                detail: `${formatLogScope(scope)}; 原因：${reason}`
            }))
            return false
        }

        if (result.parseError != null) {
            const parseError = result.parseError
            void trace.end({ status: 'error', summary: '记忆提取结果解析失败', error: parseError })
            logger.summary(
                '记忆提取结果解析失败',
                (fields) => `${formatLogScope(fields)}; 原因：${parseError}`,
                'warn'
            )
            return []
        }

        const extracted = result.extracted
        let memories: MemoryEntryRecord[] = []
        if (extracted.length > 0) {
            // 铸键不变量：窗口说话人随记忆一并提交，注册与追加在变更服务
            // 的同一预设级队列操作内完成（注册先行、两事务，依据见
            // appendExtractedMemories），否则 Dream 按 key 反查标签时会缺行。
            const saved = await this.memoryWriter.appendExtractedMemories(
                { ...scope, conversationId: memorySourceId(scope.conversationId, options.routeId) },
                payload.sourceOriginMessages,
                extracted,
                payload.speakers
            )
            for (const warning of saved.warnings) {
                logger.summary(
                    '记忆提取索引同步延期',
                    `${formatLogScope(scope)}; 原因：${warning}`,
                    'warn'
                )
            }
            memories = saved.memories
            void trace.end({
                status: 'ok',
                summary: extractionSummary(payload.sourceOriginMessages.length, saved.memories, payload.speakers, saved.warnings)
            })
        } else {
            void trace.end({ status: 'ok', summary: '处理 ' + payload.sourceOriginMessages.length + ' 条消息，未提取到新记忆' })
        }

        logger.diagnosticSummary(() => ({
            event: '记忆提取完成',
            detail: `${formatLogScope(scope)}; 提取记忆：${extracted.length} 条`
        }))
        return memories
    }
}

const memoryTypes = { identity: '身份', preference: '偏好', fact: '事实', plan: '计划', context: '背景', other: '其他' }

function extractionSummary(count: number, memories: MemoryEntryRecord[], speakers: MemorySpeaker[], warnings: string[]) {
    const labels = new Map(speakers.map(speaker => [speaker.speakerKey, speaker.speakerLabel]))
    const sections = ['处理 ' + count + ' 条消息，新增 ' + memories.length + ' 条记忆']
    for (const memory of memories) {
        const lines = ['[' + memoryTypes[memory.type] + '] ' + memory.content]
        if (memory.keywords.length) lines.push('关键词：' + memory.keywords.join('、'))
        if (memory.importance !== null) lines.push('重要性：' + memory.importance)
        if (memory.speakerKeys.length) lines.push('关联用户：' + memory.speakerKeys.map(key => labels.get(key) ?? key).join('、'))
        sections.push(lines.join('\n'))
    }
    return [...sections, ...warnings].join('\n\n')
}
