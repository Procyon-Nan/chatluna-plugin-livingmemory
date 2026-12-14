import type { PluginRun } from '@chatluna/conversations'
import type { MemoryEntryRecord, MemorySpeaker } from '../../../contracts/memory.ts'
import { toError } from '../../shared/utils.ts'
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

/** 吸收预算：窗口＋半窗。窗口是模糊预算而非硬上限，块内盈余不超过半窗。 */
const calculateChunkMessageBudget = (window: number): number =>
    window + Math.floor(window / 2)

/**
 * 段尾的交流长度：末条用户消息（触发消息）起至回复 run 结束。无用户
 * 消息的段（孤儿回复 run，触发消息未被记录）整段视为一个交流。
 */
const countTrailingExchangeMessages = (
    segment: readonly ChatHistoryEntry[]
): number => {
    let exchangeStart = segment.length - 1
    while (exchangeStart > 0 && segment[exchangeStart].role === 'assistant') {
        exchangeStart -= 1
    }
    return segment.length - exchangeStart
}

/**
 * 锚定筛选：交流（触发消息＋回复 run）无条件保留；闲聊只保留最新交流
 * 前方一个提取窗口内的部分——核心边界从积压末尾按「最新交流＋窗口」
 * 条向旧推进，核心内的段整段保留，核心外的段剥掉闲聊只留交流；边界
 * 切进交流时整段交流保留。被丢弃的闲聊随游标推进，不再进入后续提取。
 */
const selectAnchoredUnits = (
    segments: readonly ChatHistoryEntry[][],
    window: number
): ChatHistoryEntry[][] => {
    if (segments.length === 0) {
        return []
    }

    const units: ChatHistoryEntry[][] = []
    let coreRemaining =
        countTrailingExchangeMessages(segments[segments.length - 1]) + window

    for (let index = segments.length - 1; index >= 0; index -= 1) {
        const segment = segments[index]
        const covered = Math.min(coreRemaining, segment.length)
        const keepLength = Math.min(
            segment.length,
            Math.max(covered, countTrailingExchangeMessages(segment))
        )
        units.unshift(segment.slice(segment.length - keepLength))
        coreRemaining -= covered
    }

    return units
}

/**
 * 尾锚定装包：以传入的原子单位从最新向旧并入，累计不超过吸收预算即
 * 并入同块——最新内容优先保有上下文；余量更大时作为前序块继续同规则
 * 提取；超出预算的单位独立成块、不截断。锚定模式传入锚定筛选后的单元
 * （核心后缀＋核心外的交流），旁听模式传入切片后的子块。
 */
const packChunksFromLatest = (
    units: readonly ChatHistoryEntry[][],
    window: number
): ChatHistoryEntry[][] => {
    const absorbLimit = calculateChunkMessageBudget(window)
    const chunks: ChatHistoryEntry[][] = []
    let consumed = units.length

    while (consumed > 0) {
        let start = consumed - 1
        let size = units[consumed - 1].length
        while (start > 0 && size + units[start - 1].length <= absorbLimit) {
            start -= 1
            size += units[start].length
        }
        chunks.unshift(units.slice(start, consumed).flat())
        consumed = start
    }

    return chunks
}

/**
 * 旁听切片：超出吸收预算的超长段切成不超过预算的子块，边界尽量落在
 * assistant 之后；预算内的段保持原子。
 */
const splitOverheardUnits = (
    segments: readonly ChatHistoryEntry[][],
    window: number
): ChatHistoryEntry[][] => {
    const absorbLimit = calculateChunkMessageBudget(window)
    const units: ChatHistoryEntry[][] = []
    for (const segment of segments) {
        if (segment.length <= absorbLimit) {
            units.push(segment)
            continue
        }
        let start = 0
        while (segment.length - start > absorbLimit) {
            let lastAssistant = -1
            for (let index = start; index < start + absorbLimit; index += 1) {
                if (segment[index].role === 'assistant') {
                    lastAssistant = index
                }
            }
            const cut =
                lastAssistant >= 0 ? lastAssistant + 1 : start + absorbLimit
            units.push(segment.slice(start, cut))
            start = cut
        }
        units.push(segment.slice(start))
    }
    return units
}

/**
 * 段锚定切块：以连续 assistant 段的末条闭合交流段，旁听模式同时接收
 * 末尾用户消息段。两种模式共用 packChunksFromLatest
 * 从尾向旧模糊装包；锚定模式先经 selectAnchoredUnits 丢弃核心窗口之外
 * 的闲聊，旁听模式先经 splitOverheardUnits 把超预算段切成预算内子块。
 */
export const planExtractionChunks = (
    entries: readonly ChatHistoryEntry[],
    window: number,
    includeOverheard: boolean
): ChatHistoryEntry[][] => {
    if (window <= 0 || entries.length === 0) {
        return []
    }

    const segments: ChatHistoryEntry[][] = []
    let current: ChatHistoryEntry[] = []
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]
        current.push(entry)
        const closesSegment =
            entry.role === 'assistant' &&
            (index + 1 === entries.length ||
                entries[index + 1].role !== 'assistant')
        if (closesSegment) {
            segments.push(current)
            current = []
        }
    }

    if (!includeOverheard) {
        return packChunksFromLatest(
            selectAnchoredUnits(segments, window),
            window
        )
    }
    if (current.length > 0) segments.push(current)
    return packChunksFromLatest(splitOverheardUnits(segments, window), window)
}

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
