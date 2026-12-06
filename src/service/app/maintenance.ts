import type { Context } from 'cordis'
import type {} from '@cordisjs/plugin-timer'
import type { LivingMemoryRepository } from '../persistence/repository.ts'
import type { LivingMemoryMutationService } from './mutation_service.ts'
import type { LivingMemoryLogger } from '../logging/logger.ts'

const DAY_MS = 86_400_000

export const LIVING_MEMORY_MAINTENANCE_INTERVAL = DAY_MS

export interface LivingMemoryMaintenanceDeps {
    repository: LivingMemoryRepository
    mutations: LivingMemoryMutationService
    logger: LivingMemoryLogger
}

/** 启动后和每日定时清理过期归档记忆。 */
export class LivingMemoryMaintenance {
    /** 归档清理串行执行，启动清理与定时清理不会同时扫同一预设。 */
    private cleanup: Promise<void> = Promise.resolve()

    constructor(
        private readonly ctx: Context,
        private readonly deps: LivingMemoryMaintenanceDeps
    ) {}

    /** 每日维护。宿主未装定时器服务时返回的注销函数为空操作。 */
    schedule(): () => void {
        const timer = this.ctx.get('timer')
        if (timer === undefined) return () => {}
        return timer.interval(() => {
            this.queueArchivedCleanup('scheduled')
        }, LIVING_MEMORY_MAINTENANCE_INTERVAL)
    }

    /** 索引就绪后执行的启动清理；调用方需在其后 await `settled()`。 */
    queueStartupArchivedCleanup(): void {
        this.queueArchivedCleanup('startup')
    }

    settled(): Promise<void> {
        return this.cleanup
    }

    private queueArchivedCleanup(trigger: 'startup' | 'scheduled') {
        this.cleanup = this.cleanup.then(() =>
            this.cleanupExpiredArchivedMemories(trigger)
        )
    }

    private async cleanupExpiredArchivedMemories(
        trigger: 'startup' | 'scheduled'
    ) {
        try {
            const presetIds = await this.deps.repository.listEntryPresetIds()
            const now = new Date()
            let deleted = 0
            for (const presetId of presetIds) {
                const result =
                    await this.deps.mutations.deleteExpiredArchivedMemories(
                        presetId,
                        now
                    )
                deleted += result.deleted
            }
            if (deleted > 0) {
                this.deps.logger.summary(
                    '过期归档记忆清理完成',
                    `删除记忆：${deleted} 条`
                )
            }
        } catch (error) {
            this.deps.logger.summary(
                '过期归档记忆清理失败',
                `触发方式：${trigger === 'startup' ? '启动维护' : '定时维护'}`,
                'warn',
                error
            )
        }
    }
}
