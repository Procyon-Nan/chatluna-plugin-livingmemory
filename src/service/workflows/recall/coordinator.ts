import { PresetTasks } from '../preset_tasks.ts'
import { isCustomConversation, type RouteSettings } from '../../../routing.ts'
import { isModelConfigured } from '../../shared/utils.ts'
import { SerialTaskQueue } from '../../shared/serial_task_queue.ts'
import { memorySourceId, scopeKey, snapshotScopeOf } from '../../memory/helpers.ts'
import { formatLogBlock, formatLogScope, type LivingMemoryLogger } from '../../logging/logger.ts'
import { renderSnapshotText } from '../../memory/snapshot/snapshot_text.ts'
import { renderLivingMemoryTranscript } from '../../transcript/transcript_renderer.ts'
import type { LivingMemoryAgenticRecallExecutor } from './agentic_recall.ts'
import type {
    JobRepository,
    SnapshotRepository
} from '../../../contracts/workflows.ts'
import type { ChatHistoryScope, LivingMemoryChatHistory } from '../../chat_history.ts'
import type {
    LivingMemoryTranscriptMessage,
    MemoryScope,
    SnapshotScope
} from '../../../contracts/memory.ts'

type RecallSettings = Pick<RouteSettings, 'recallIntervalMessages' | 'snapshotMaxLines' | 'enableConversationIsolation' | 'snapshotScope'>

/** 召回间隔锚点所需的消息日志读取面。 */
type RecallMessageLog = Pick<LivingMemoryChatHistory, 'after'>

type RecallAgenticExecutor = Pick<LivingMemoryAgenticRecallExecutor, 'run'>
export type RecallWorkflowRepository = Pick<JobRepository, 'createFailedJob'> &
    Pick<SnapshotRepository, 'upsertSnapshot' | 'getLatestSnapshotByScope'>

interface RecallWindow {
    /** 上次召回的聊天位置；下一次只统计此后的真实聊天条数。 */
    anchor?: number
    pending?: { controller: AbortController; done: Promise<void> }
}

export class LivingMemoryRecallCoordinator {
    readonly tasks = new PresetTasks()
    private readonly snapshotUpdates = new SerialTaskQueue()
    private readonly windows = new Map<string, RecallWindow>()
    constructor(
        private readonly subModel: string,
        private readonly messageLog: RecallMessageLog,
        private readonly repository: RecallWorkflowRepository,
        private readonly agenticRecall: RecallAgenticExecutor,
        private readonly logger: LivingMemoryLogger
    ) {}

    async queue(
        settings: RecallSettings,
        scope: ChatHistoryScope,
        chatHistory: LivingMemoryTranscriptMessage[],
        currentPosition: number,
        routeId?: string
    ) {
        if (settings.recallIntervalMessages === 0 || !chatHistory.length) return
        if (this.tasks.blocked(scope.presetId)) return
        if (!isModelConfigured(this.subModel)) {
            this.logger.diagnosticSummary(() => ({
                event: '跳过记忆召回',
                detail: `${formatLogScope(scope)}; 原因：召回模型未配置`
            }))
            return
        }

        const isolateSource = settings.enableConversationIsolation && isCustomConversation(scope.conversationId)
        const sourceId = isolateSource ? memorySourceId(scope.conversationId, routeId) : undefined
        const key = scopeKey(scope, sourceId)
        let window = this.windows.get(key)
        if (!window) {
            window = {}
            this.windows.set(key, window)
        }
        if (window.anchor !== undefined) {
            const messagesSinceRecall = (await this.messageLog.after(scope, window.anchor, currentPosition + 1, sourceId)).length
            if (messagesSinceRecall < settings.recallIntervalMessages) {
                this.logger.diagnosticSummary(() => ({
                    event: '跳过记忆召回',
                    detail: `${formatLogScope(scope)}; 召回消息阈值：${messagesSinceRecall}/${settings.recallIntervalMessages} 条`
                }))
                return
            }
        }

        if (this.tasks.blocked(scope.presetId) || this.windows.get(key) !== window) return

        if (window.pending) {
            this.logger.diagnosticSummary(() => ({
                event: '跳过记忆召回',
                detail: `${formatLogScope(scope)}; 原因：当前召回任务运行中`
            }))
            return
        }

        const input = renderLivingMemoryTranscript(chatHistory)
        const runLogger = this.logger.with({ ...scope })
        window.anchor = currentPosition
        const snapshotScope = snapshotScopeOf(scope, settings)
        const snapshotKey = JSON.stringify([snapshotScope.presetId, snapshotScope.conversationId])
        const controller = new AbortController()
        const done = this.tasks.run(scope.presetId, async presetSignal => {
            const signal = AbortSignal.any([controller.signal, presetSignal])
            try {
                await this.snapshotUpdates.run(snapshotKey, () =>
                    this.run(settings, scope, snapshotScope, input, runLogger, signal, sourceId)
                )
            } catch (error) {
                delete window.anchor
                if (signal.aborted) return
                runLogger.summary('记忆召回失败', fields => formatLogScope(fields), 'warn', error)
            } finally {
                delete window.pending
            }
        })
        window.pending = { controller, done }
    }

    async stop() {
        await this.tasks.stop('记忆召回服务正在停止。')
        this.windows.clear()
    }

    async clearByConversation(conversationId: string) {
        const pending: Promise<void>[] = []
        for (const [key, window] of this.windows) {
            if (!key.endsWith(`\n${conversationId}`)) continue
            this.windows.delete(key)
            if (window.pending) {
                window.pending.controller.abort()
                pending.push(window.pending.done)
            }
        }
        await Promise.all(pending)
    }

    private async run(
        settings: RecallSettings,
        scope: MemoryScope,
        snapshotScope: SnapshotScope,
        input: string,
        logger: LivingMemoryLogger,
        signal: AbortSignal,
        sourceId?: string
    ) {
        signal.throwIfAborted()
        const startedAt = new Date()
        try {
            const snapshot =
                await this.repository.getLatestSnapshotByScope(snapshotScope)
            const snapshotText = renderSnapshotText(snapshot?.items ?? [])
            const snapshotLines =
                snapshotText === '' ? [] : snapshotText.split(/\r?\n/)
            const updatedSnapshot = await this.agenticRecall.run(
                settings,
                sourceId ? { ...scope, conversationId: sourceId } : scope,
                input,
                snapshotLines,
                async (item) => {
                    signal.throwIfAborted()
                    await this.repository.upsertSnapshot(
                        snapshotScope,
                        JSON.stringify(item.toolCallSummary),
                        [item]
                    )
                },
                logger,
                signal
            )
            // 模型已返回但取消已到：快照不再更新，也不记失败任务。
            signal.throwIfAborted()
            if (updatedSnapshot == null) {
                logger.summary(
                    '召回结束',
                    `${formatLogScope(scope)}; 结果：沿用当前快照`
                )
                return
            }

            logger.summary(
                '召回快照已更新',
                [
                    `${formatLogScope(scope)}; 命中记忆：${updatedSnapshot.matchedMemories.length} 条`,
                    formatLogBlock({ title: '召回快照', value: renderSnapshotText([updatedSnapshot]) })
                ].join('\n')
            )
        } catch (error) {
            // 取消不是召回失败：不写失败任务。
            signal.throwIfAborted()
            await this.repository.createFailedJob(
                scope,
                'recall',
                input,
                error,
                startedAt
            )
            throw error
        }
    }
}
