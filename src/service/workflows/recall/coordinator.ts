import type { Logger } from 'cordis'
import type { PluginRun } from '@chatluna/conversations'
import { diffArrays } from 'diff'
import { PresetTasks } from '../preset_tasks.ts'
import { isCustomConversation, type RouteSettings } from '../../../routing.ts'
import { isModelConfigured, toError } from '../../shared/utils.ts'
import { SerialTaskQueue } from '../../shared/serial_task_queue.ts'
import { memorySourceId, scopeKey, snapshotScopeOf } from '../../memory/helpers.ts'
import { renderSnapshotText } from '../../memory/snapshot/snapshot_text.ts'
import { renderLivingMemoryTranscript } from '../../transcript/transcript_renderer.ts'
import type { LivingMemoryAgenticRecallExecutor } from './agentic_recall.ts'
import type { SnapshotRepository } from '../../../contracts/workflows.ts'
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
export type RecallWorkflowRepository = Pick<SnapshotRepository, 'upsertSnapshot' | 'getLatestSnapshotByScope' | 'clearSnapshot'>

const snapshotKey = (scope: SnapshotScope) => JSON.stringify([scope.presetId, scope.conversationId])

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
        private readonly logger: Pick<Logger, 'warn'>
    ) {}

    async queue(
        settings: RecallSettings,
        scope: ChatHistoryScope,
        chatHistory: LivingMemoryTranscriptMessage[],
        currentPosition: number,
        { routeId, record }: { routeId: string; record: (title: string) => PluginRun }
    ) {
        if (settings.recallIntervalMessages === 0 || !chatHistory.length) return
        if (this.tasks.blocked(scope.presetId)) return
        const skip = (summary: string) => {
            void record('记忆召回 · ' + summary).end({ status: 'skipped', summary })
        }
        if (!isModelConfigured(this.subModel)) {
            skip('召回模型未配置')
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
            if (this.tasks.blocked(scope.presetId) || this.windows.get(key) !== window) return
            const progress = `${messagesSinceRecall}/${settings.recallIntervalMessages} 条`
            if (window.pending || messagesSinceRecall < settings.recallIntervalMessages) {
                const reason = window.pending ? '上一次召回仍在进行' : '等待召回'
                skip(`${reason} · ${progress}`)
                return
            }
        }

        const recallScope = sourceId ? { ...scope, conversationId: sourceId } : scope
        const input = renderLivingMemoryTranscript(chatHistory)
        const trace = record('记忆召回')
        window.anchor = currentPosition
        const snapshotScope = snapshotScopeOf(scope, settings)
        const controller = new AbortController()
        const done = this.tasks.run(scope.presetId, async presetSignal => {
            const signal = AbortSignal.any([controller.signal, presetSignal])
            try {
                await this.snapshotUpdates.run(snapshotKey(snapshotScope), () =>
                    this.run(settings, recallScope, snapshotScope, input, signal, trace)
                )
            } catch (error) {
                delete window.anchor
                if (signal.aborted) {
                    void trace.end({ status: 'skipped', summary: '召回已取消' })
                    return
                }
                void trace.end({ status: 'error', summary: '召回失败', error: toError(error).message })
                this.logger.warn(`记忆召回失败，预设 ${scope.presetId}，会话 ${scope.conversationId} %o`, error)
            } finally {
                delete window.pending
            }
        })
        window.pending = { controller, done }
    }

    /** 与同一快照的召回串行，避免清除后被在途召回写回。 */
    clearSnapshot(scope: SnapshotScope) {
        return this.tasks.run(scope.presetId, () =>
            this.snapshotUpdates.run(snapshotKey(scope), () => this.repository.clearSnapshot(scope))
        )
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
        signal: AbortSignal,
        trace: PluginRun
    ) {
        signal.throwIfAborted()
        const snapshot =
            await this.repository.getLatestSnapshotByScope(snapshotScope)
        const snapshotText = renderSnapshotText(snapshot?.items ?? [])
        const snapshotLines =
            snapshotText === '' ? [] : snapshotText.split(/\r?\n/)
        const updatedSnapshot = await this.agenticRecall.run(
            settings,
            scope,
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
            signal,
            trace
        )
        signal.throwIfAborted()
        if (updatedSnapshot === null) {
            void trace.end({ status: 'ok', summary: '沿用当前快照' })
            return
        }

        const updatedText = renderSnapshotText([updatedSnapshot])
        void trace.end({ status: 'ok', summary: snapshotDiff(snapshotLines, updatedText) })
    }
}

function snapshotDiff(before: string[], text: string) {
    const after = text ? text.split(/\r?\n/) : []
    const changes = diffArrays(before, after)
    if (!changes.some(change => change.added || change.removed)) return '已更新快照 · 内容未变化'
    const lines = changes.flatMap(change => {
        let prefix = '  '
        if (change.added) prefix = '+ '
        if (change.removed) prefix = '- '
        return change.value.map(line => prefix + line)
    })
    return ['已更新快照（+ 新增，- 删除）', ...lines].join('\n')
}
