import assert from 'node:assert/strict'
import { withLivingMemoryRepository } from './persistence-test-utils.ts'
import { LivingMemoryMaintenance } from '../src/service/app/maintenance.ts'
import { LivingMemoryMutationService } from '../src/service/app/mutation_service.ts'
import type { LivingMemoryRepository } from '../src/service/persistence/repository.ts'
import type { LivingMemoryMutationService as MutationService } from '../src/service/app/mutation_service.ts'
import { createCapturedLogger } from './workflow-test-utils.ts'
import type { MemoryEntryRecord } from '../src/contracts/memory.ts'

const DAY = 86_400_000

const silentIndex = {
    applyMutation: async () => {},
    clearPreset: async () => {},
    reconcilePreset: async () => {},
    waitForMaintenance: async () => {},
    assertPresetReady: () => {},
    startRebuild: () => {}
}

const maintenanceOf = (
    ctx: Parameters<Parameters<typeof withLivingMemoryRepository>[0]>[0],
    repository: LivingMemoryRepository
) => {
    const captured = createCapturedLogger()
    const mutations = new LivingMemoryMutationService(
        repository,
        silentIndex as never,
        captured.logger
    ) as LivingMemoryMutationService & MutationService
    return {
        maintenance: new LivingMemoryMaintenance(ctx, {
            repository,
            mutations,
            logger: captured.logger
        }),
        info: captured.info,
        warnings: captured.warnings
    }
}

it('deletes an archived entry only after its importance-weighted decay', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const now = new Date()
        const create = (
            id: string,
            status: MemoryEntryRecord['status'],
            age: number,
            importance: number
        ) =>
            ctx.database.create('living_memory_entry', {
                id,
                presetId: 'preset-1',
                speakerKeys: [],
                type: 'fact',
                status,
                content: id,
                keywords: [],
                summary: null,
                sentiment: null,
                importance,
                sourceConversationId: null,
                sourceOrigins: [],
                createdAt: new Date(now.getTime() - age),
                updatedAt: new Date(now.getTime() - age)
            })

        await create('expired', 'archived', 400 * DAY, 1)
        // 重要度为 0 时衰减期为 0：过了 7 天宽限期才删除，宽限期内保留。
        await create('inside-grace', 'archived', 3 * DAY, 0)
        await create('active', 'active', 400 * DAY, 1)

        const { maintenance } = maintenanceOf(ctx, repository)
        maintenance.queueStartupArchivedCleanup()
        await maintenance.settled()

        const remaining = (
            await ctx.database.get('living_memory_entry', {}, ['id'])
        ).map((entry) => entry.id)
        assert.deepEqual(remaining.sort(), ['active', 'inside-grace'])
    })
})
