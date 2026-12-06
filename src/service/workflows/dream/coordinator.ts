import { randomUUID } from 'node:crypto'
import { PresetTasks } from '../preset_tasks.ts'
import type { LivingMemoryDreamService } from './service.ts'
import type { LivingMemoryLogger } from '../../logging/logger.ts'
import type { DreamTriggerResult } from '../../../contracts/workflows.ts'
import { SerialTaskQueue } from '../../shared/serial_task_queue.ts'
import type { DreamRunInput } from './types.ts'

const DREAM_MIN_ACTIVE_MEMORY_COUNT = 30

interface DreamCoordinatorRepository {
    countActiveEntries(presetId: string): Promise<number>
}

export class LivingMemoryDreamCoordinator {
    readonly tasks = new PresetTasks()
    private readonly queue = new SerialTaskQueue()
    private readonly runningJobs = new Map<string, string>()

    constructor(
        private readonly dream: Pick<LivingMemoryDreamService, 'run'>,
        private readonly repository: DreamCoordinatorRepository,
        private readonly logger: LivingMemoryLogger
    ) {}

    start(presetId: string): Promise<DreamTriggerResult> {
        this.tasks.assertAvailable(presetId)
        if (this.queue.has(presetId)) {
            return Promise.resolve({
                success: true,
                started: false,
                reason: 'preset-locked',
                runningJobId: this.runningJobs.get(presetId)
            })
        }
        const started = Promise.withResolvers<DreamTriggerResult>()
        const task = this.enqueue(presetId, async signal => {
            try {
                signal.throwIfAborted()
                const count = await this.repository.countActiveEntries(presetId)
                if (count < DREAM_MIN_ACTIVE_MEMORY_COUNT) {
                    started.resolve({ success: true, started: false, reason: 'insufficient-memories' })
                    return
                }
                await this.runJob(presetId, { mode: 'full' }, signal, () =>
                    started.resolve({ success: true, started: true })
                )
            } catch (error) {
                started.reject(error)
                throw error
            }
        })
        // 真正开跑就返回；未启动时先释放预设锁，使调用方可以立即重试。
        return started.promise.then(async result => {
            if (!result.started) await task
            return result
        }, async error => {
            await task
            throw error
        })
    }

    queueAfterExtraction(presetId: string, memoryIds: string[]) {
        if (this.tasks.blocked(presetId)) return
        void this.enqueue(presetId, signal =>
            this.runJob(presetId, { mode: 'post-extraction', memoryIds }, signal)
        )
    }

    private enqueue(presetId: string, run: (signal: AbortSignal) => Promise<void>) {
        return this.tasks.run(presetId, signal => this.queue
            .run(presetId, () => run(signal))
            .catch((error) => {
                this.logger.summary(
                    'Dream 任务执行失败',
                    `预设：${presetId}`,
                    'error',
                    error
                )
            }))
    }

    private async runJob(
        presetId: string,
        input: DreamRunInput,
        signal: AbortSignal,
        onStarted?: () => void
    ) {
        signal.throwIfAborted()
        const jobId = randomUUID()
        this.runningJobs.set(presetId, jobId)
        onStarted?.()
        const logger = this.logger.with({
            jobId,
            presetId
        })
        try {
            logger.summary(
                'Dream 开始',
                `预设：${presetId}; 模式：${input.mode === 'full' ? 'Dream 流程' : '提取后整理'}`
            )
            const result = await this.dream.run(presetId, logger, signal, input)
            const outcomes = {
                completed: { event: 'Dream 完成', level: 'info' },
                partial: { event: 'Dream 部分完成', level: 'warn' },
                failed: { event: 'Dream 失败', level: 'error' }
            } as const
            const outcome = outcomes[result.status]
            const lines = [
                `预设：${presetId}`,
                input.mode === 'full'
                    ? `处理记忆：${result.processedCount}/${result.entryCount} 条; 批次：${result.batchCount} 批; 跳过：${result.skipped} 批`
                    : `新记忆：${input.memoryIds.length} 条; 处理项次：${result.processedCount}/${result.entryCount}; 分组：${result.batchCount} 组; 未整理种子：${result.untouchedSeedIds.length} 条; 跳过：${result.skipped} 组`,
                `操作统计：检查 ${result.kept} 条; 合并 ${result.merged} 次; 拆分 ${result.split} 次; 更新 ${result.updated} 条; 归档 ${result.archived} 条（含合并、拆分来源）`
            ]
            if (result.error) lines.push(`原因：${result.error}`)
            logger.summary(outcome.event, lines, outcome.level)
        } catch (error) {
            logger.summary(
                'Dream 失败',
                `预设：${presetId}; 任务：${jobId}`,
                'error',
                error
            )
        } finally {
            this.runningJobs.delete(presetId)
        }
    }

    async stop() {
        await this.tasks.stop('Dream 服务正在停止。')
    }
}
