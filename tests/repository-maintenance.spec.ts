import { DatabaseSync } from 'node:sqlite'
import { dropLegacyJobTable } from '../src/service/persistence/tables.ts'
import assert from 'node:assert/strict'
import type { LivingMemoryRepository } from '../src/service/persistence/repository.ts'
import { withLivingMemoryRepository } from './persistence-test-utils.ts'

const createPresetData = async (
    repository: LivingMemoryRepository,
    presetId: string
) => {
    const scope = {
        conversationId: `${presetId}-conversation`,
        presetId
    }
    await repository.createMemory(
        scope,
        {
            type: 'fact',
            content: `${presetId} memory`
        },
        [`${presetId}-speaker`]
    )
    await repository.upsertSnapshot(scope, `${presetId} query`, [])
    await repository.upsertPresetSpeaker({
        presetId,
        speakerKey: `${presetId}-speaker`,
        speakerLabel: `${presetId} speaker`
    })
    await repository.replaceUserProfile(presetId, {
        speakerKey: `${presetId}-speaker`,
        speakerLabel: `${presetId} speaker`,
        content: `${presetId} profile`,
        sourceMemoryIds: []
    })
}

it('drops only the legacy job table on upgrade and safely repeats on startup', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        const driver = ctx.database.select('living_memory_entry').driver
        assert.ok('db' in driver && driver.db instanceof DatabaseSync)
        const db = driver.db
        const table = db.prepare("SELECT name FROM sqlite_schema WHERE name = 'living_memory_job'")
        assert.equal(table.get(), undefined)
        await dropLegacyJobTable(ctx)

        await createPresetData(repository, 'upgrade')
        const before = await repository.exportPresetData('upgrade')
        db.exec("CREATE TABLE living_memory_job (id TEXT PRIMARY KEY); INSERT INTO living_memory_job VALUES ('old')")
        await dropLegacyJobTable(ctx)
        assert.equal(table.get(), undefined)
        await dropLegacyJobTable(ctx)
        const after = await repository.exportPresetData('upgrade')
        assert.deepEqual(after.entries, before.entries)
        assert.deepEqual(after.userProfiles, before.userProfiles)
        assert.ok(await repository.getLatestSnapshotByScope({ presetId: 'upgrade', conversationId: 'upgrade-conversation' }))
    })
})

it('lists stored presets and clears only the selected preset', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        await createPresetData(repository, 'preset-clear')
        await createPresetData(repository, 'preset-keep')

        assert.deepEqual((await repository.listDistinctPresetIds()).sort(), [
            'preset-clear',
            'preset-keep'
        ])

        await repository.clearAllByPreset('preset-clear')

        const targetCounts = await Promise.all([
            ctx.database.get('living_memory_entry', {
                presetId: 'preset-clear'
            }),
            ctx.database.get('living_memory_entry_speaker', {
                presetId: 'preset-clear'
            }),
            ctx.database.get('living_memory_snapshot', {
                presetId: 'preset-clear'
            }),
            ctx.database.get('living_memory_user_profile', {
                presetId: 'preset-clear'
            }),
            ctx.database.get('living_memory_preset_speaker', {
                presetId: 'preset-clear'
            })
        ])
        assert.ok(targetCounts.every((records) => records.length === 0))

        const retainedCounts = await Promise.all([
            ctx.database.get('living_memory_entry', {
                presetId: 'preset-keep'
            }),
            ctx.database.get('living_memory_entry_speaker', {
                presetId: 'preset-keep'
            }),
            ctx.database.get('living_memory_snapshot', {
                presetId: 'preset-keep'
            }),
            ctx.database.get('living_memory_user_profile', {
                presetId: 'preset-keep'
            }),
            ctx.database.get('living_memory_preset_speaker', {
                presetId: 'preset-keep'
            })
        ])
        assert.ok(retainedCounts.every((records) => records.length === 1))
        assert.deepEqual(await repository.listDistinctPresetIds(), [
            'preset-keep'
        ])
    })
})

it('folds empty conversation keys to null and preserves real keys', async () => {
    await withLivingMemoryRepository(async (_ctx, repository) => {
        const manual = await repository.createMemory(
            { conversationId: '', presetId: 'preset-scope' },
            { type: 'fact', content: 'manual memory' }
        )
        assert.equal(manual.sourceConversationId, null)

        const grouped = await repository.createMemory(
            { conversationId: 'group:10001', presetId: 'preset-scope' },
            { type: 'fact', content: 'group memory' }
        )
        assert.equal(grouped.sourceConversationId, 'group:10001')
    })
})
