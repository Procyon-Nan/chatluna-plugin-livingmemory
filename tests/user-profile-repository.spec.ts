import { migrateSpeakerIdentities } from '../src/service/persistence/speaker_migration.ts'
import assert from 'node:assert/strict'
import { createSpeakerKey } from '../src/service/memory/speaker_identity.ts'
import { testSpeaker, withLivingMemoryRepository } from './persistence-test-utils.ts'

it('reads one profile per speaker in request order and writes back to the same row', async () => {
    await withLivingMemoryRepository(async (ctx, repository) => {
        for (const [id, speakerKey, day] of [['z', 'alice', 1], ['a', 'alice', 1], ['later', 'alice', 2], ['b', 'bob', 1]] as const) {
            const date = new Date(2026, 10, day)
            await ctx.database.create('living_memory_user_profile', {
                id, presetId: 'p', speakerKey, speakerLabel: speakerKey, content: id,
                createdAt: date, updatedAt: date
            })
        }
        const read = () => repository.listUserProfilesBySpeakerKeys('p', ['bob', 'missing', 'alice', 'bob'])
        assert.deepEqual((await read()).map(profile => profile.id), ['b', 'a'])
        await repository.replaceUserProfile('p', { speakerKey: 'alice', speakerLabel: 'Alice', content: '新版' })
        assert.deepEqual((await read()).map(profile => [profile.id, profile.content]), [['b', 'b'], ['a', '新版']])
    })
})

it('keeps the person name stable when an account nickname changes', async () => {
    await withLivingMemoryRepository(async (_ctx, repository) => {
        const identity = { platform: 'onebot', speakerId: '42', speakerKey: createSpeakerKey('onebot', '42') }
        await repository.registerSpeakers('p', [{ ...identity, speakerLabel: '原昵称' }])
        await repository.replaceUserProfile('p', {
            speakerKey: identity.speakerKey, speakerLabel: '原昵称', content: '人物画像'
        })
        await repository.registerSpeakers('p', [{ ...identity, speakerLabel: '小林', speakerAliases: ['曾用名'] }])
        const [speaker] = await repository.listPresetSpeakers('p')
        assert.equal(speaker.speakerLabel, '原昵称')
        const [profile] = await repository.listUserProfilesByPreset('p')
        assert.equal(profile.speakerLabel, '原昵称')
        assert.equal(profile.speakerKey, identity.speakerKey)
        assert.deepEqual(speaker.accounts, [{ platform: 'onebot', speakerId: '42', nickname: '小林' }])
    })
})

it('migrates confirmed keys together and isolates unconfirmed profiles across platforms', async () => {
    await withLivingMemoryRepository(async (ctx, repo) => {
        const presetId = 'p'
        const user = testSpeaker('Alice', '42')
        const db = ctx.database
        for (const [key, platform] of [['legacy', 'onebot'], ['unknown', null]] as const) {
            await db.create('living_memory_preset_speaker', {
                id: key, presetId, speakerKey: key, speakerLabel: 'Alice', speakerAliases: ['Alice'],
                speakerId: '42', platform, createdAt: new Date(), updatedAt: new Date()
            })
            await repo.replaceUserProfile(presetId, {
                speakerKey: key, speakerLabel: 'Alice', content: key
            })
        }
        const entry = await repo.createMemory({ presetId, conversationId: '' }, { type: 'fact', content: 'test' }, ['legacy', 'unknown'])
        await migrateSpeakerIdentities(ctx)
        await migrateSpeakerIdentities(ctx)
        const other = testSpeaker('Alice', '42', 'discord')
        await repo.registerSpeakers(presetId, [other])
        assert.deepEqual((await repo.getEntryById(entry.id))?.speakerKeys, [user.speakerKey])
        assert.deepEqual(await repo.listActiveMemorySpeakerLinks(presetId, [user.speakerKey, 'legacy', 'unknown']), [
            { speakerKey: user.speakerKey, memoryId: entry.id }
        ])
        assert.deepEqual(await repo.listUserProfilesBySpeakerKeys(presetId, [other.speakerKey]), [])
        assert.equal((await repo.listUserProfilesBySpeakerKeys(presetId, [user.speakerKey]))[0].content, 'legacy')
        const [backup] = await db.get('living_memory_identity_backup', { id: 'preset:p' })
        assert.equal(JSON.parse(backup.data).profiles.length, 2)
        await repo.clearAllByPreset(presetId)
        assert.deepEqual(await db.get('living_memory_identity_backup', { id: 'preset:p' }), [])
    })
})

it('isolates a legacy key shared by complete and incomplete identities', async () => {
    await withLivingMemoryRepository(async (ctx, repo) => {
        const presetId = 'shared-key'
        for (const platform of ['onebot', null]) {
            await ctx.database.create('living_memory_preset_speaker', {
                id: platform ?? 'unknown', presetId, speakerKey: 'old', speakerLabel: 'Alice',
                speakerId: '42', platform, createdAt: new Date(), updatedAt: new Date()
            })
        }
        await repo.replaceUserProfile(presetId, {
            speakerKey: 'old', speakerLabel: 'Alice', content: '旧画像'
        })
        await migrateSpeakerIdentities(ctx)
        assert.deepEqual(await repo.listUserProfilesByPreset(presetId), [])
        const [backup] = await ctx.database.get('living_memory_identity_backup', { id: 'preset:' + presetId })
        assert.equal(JSON.parse(backup.data).profiles[0].content, '旧画像')
    })
})

it('upgrades a previously migrated roster without changing its memory keys', async () => {
    await withLivingMemoryRepository(async (ctx, repo) => {
        const account = testSpeaker('原名', '42')
        const presetId = 'existing'
        await ctx.database.create('living_memory_identity_backup', { id: 'completed', data: '[]' })
        await ctx.database.create('living_memory_preset_speaker', {
            id: 'legacy', presetId, ...account, createdAt: new Date(), updatedAt: new Date()
        })
        await migrateSpeakerIdentities(ctx)
        await migrateSpeakerIdentities(ctx)
        const [person] = await repo.listPresetSpeakers(presetId)
        assert.equal(person.speakerKey, account.speakerKey)
        assert.deepEqual(person.accounts, [{ platform: 'onebot', speakerId: '42', nickname: '原名' }])
    })
})
