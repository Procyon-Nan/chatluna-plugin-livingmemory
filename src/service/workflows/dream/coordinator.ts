import { PresetTasks } from '../preset_tasks.ts'
import type { LivingMemoryDreamJobRunner } from './job_runner.ts'
import type { LivingMemoryLogger } from '../../logging/logger.ts'
import type {
    DreamTriggerResult,
    JobRepository
} from '../../../contracts/workflows.ts'
import type { MemoryScope } from '../../../contracts/memory.ts'
import { SerialTaskQueue } from '../../shared/serial_task_queue.ts'
import type { DreamRunInput } from './types.ts'

const DREAM_MIN_ACTIVE_MEMORY_COUNT = 30

export type DreamCoordinatorRepository = Pick<
    JobRepository,
    'createJob' | 'markStaleRunningJobsAsFailed'
> & {
    countActiveEntries(presetId: string): Promise<number>
}

export class LivingMemoryDreamCoordinator {
    readonly tasks = new PresetTasks()
    private readonly queue = new SerialTaskQueue()
    private readonly pendingByPreset = new Map<string, number>()
    private readonly runningJobs = new Map<string, string>()

    constructor(
        private readonly jobRunner: Pick<LivingMemoryDreamJobRunner, 'run'>,
        private readonly repository: DreamCoordinatorRepository,
        private readonly logger: LivingMemoryLogger
    ) {}

    start(presetId: string): Promise<DreamTriggerResult> {
        this.tasks.assertAvailable(presetId)
        if (this.pendingByPreset.has(presetId)) {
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
        void this.enqueue(presetId, async signal => {
            await this.runJob(presetId, { mode: 'post-extraction', memoryIds }, signal)
        })
    }

    private enqueue(presetId: string, run: (signal: AbortSignal) => Promise<void>) {
        this.pendingByPreset.set(
            presetId,
            (this.pendingByPreset.get(presetId) ?? 0) + 1
        )
        return this.tasks.run(presetId, signal => this.queue
            .run(presetId, async () => {
                try {
                    await run(signal)
                } finally {
                    // 预设锁覆盖整个运行，任务结算后才允许下一次启动。
                    const remaining = this.pendingByPreset.get(presetId)! - 1
                    if (remaining === 0) this.pendingByPreset.delete(presetId)
                    else this.pendingByPreset.set(presetId, remaining)
                }
            })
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
        const recovered = await this.repository.markStaleRunningJobsAsFailed(
            { presetId, kind: 'dream' },
            '上次 Dream 任务未完成。'
        )
        if (recovered.length > 0) {
            this.logger.diagnosticSummary(() => ({
                event: 'Dream 中断任务状态恢复完成',
                detail: `预设：${presetId}; 标记失败：${recovered.length} 个任务`
            }))
        }
        signal.throwIfAborted()
        const trigger = input.mode === 'full' ? 'manual' : 'post-extraction'
        const scope: MemoryScope = {
            conversationId: `dream:${trigger}:${presetId}`,
            presetId
        }
        const job = await this.repository.createJob(
            scope,
            'dream',
            `${trigger}:${presetId}`
        )
        this.runningJobs.set(presetId, job.id)
        onStarted?.()
        try {
            await this.jobRunner.run(scope, job.id, signal, input)
        } finally {
            this.runningJobs.delete(presetId)
        }
    }

    async stop() {
        await this.tasks.stop('Dream 服务正在停止。')
    }
}
