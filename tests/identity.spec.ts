import { LivingMemoryMessageFormatter } from '../src/service/transcript/message_formatter.ts'
import assert from 'node:assert/strict'
import * as identity from '@chatluna/identity'
import { planIdentities, registerIdentity } from '../src/service/persistence/identity.ts'
import { testSpeaker, withLivingMemoryRepository } from './persistence-test-utils.ts'

const primary = testSpeaker('主账号', '123')
const other = testSpeaker('小号', '456', 'discord')
const a = { platform: primary.platform, user: primary.speakerId }
const b = { platform: other.platform, user: other.speakerId }
const presetId = 'p'
const scope = { presetId, conversationId: 'room' }

it('syncs ChatLuna links, splits, imports and re-links without duplicating memories', async () => {
    await withLivingMemoryRepository(async (ctx, repo) => {
        await ctx.plugin(identity)
        const service = ctx.chatluna_identity
        await service.ensureAccount(a.platform, a.user)
        await service.ensureAccount(b.platform, b.user)
        for (const user of [other, primary]) {
            await repo.registerSpeakers(presetId, [user])
            await repo.replaceUserProfile(presetId, {
                speakerKey: user.speakerKey, speakerLabel: user.speakerLabel, content: user.speakerLabel + '的画像'
            })
        }
        const shared = await repo.createMemory(scope, { type: 'fact', content: '共同经历' }, [primary.speakerKey, other.speakerKey])
        const archived = await repo.createMemory(scope, { type: 'fact', content: '旧记录', status: 'archived' }, [other.speakerKey])
        const keys = async (id: string) => (await repo.getEntryById(id))!.speakerKeys
        const people = () => repo.listPresetSpeakers(presetId)
        const profiles = () => repo.listUserProfilesByPreset(presetId)
        await service.linkAccount(b, a)
        const hook = registerIdentity(ctx, repo, { runPresetMutation: (_, task) => task() })
        await hook
        assert.equal((await people()).length, 1)
        const [person] = await people()
        assert.equal(person.speakerLabel, primary.speakerLabel)
        assert.equal(person.accounts.length, 2)
        assert.deepEqual(await keys(shared.id), [person.speakerKey])
        assert.deepEqual(await keys(archived.id), [person.speakerKey])
        assert.deepEqual((await repo.getEntryById(shared.id))!.updatedAt, shared.updatedAt)
        const [merged] = await profiles()
        assert.match(merged.content, /主账号的画像/)
        assert.match(merged.content, /小号的画像/)
        assert.match(merged.content, /discord\/456/)
        const formatter = new LivingMemoryMessageFormatter(repo.userProfiles)
        const messages = [primary, other].map((account, index) => ({
            role: 'user' as const, speakerLabel: '群名片' + index, speakerKey: account.speakerKey,
            identity: { platform: account.platform, speakerId: account.speakerId, nickname: account.speakerLabel },
            contentLines: ['你好'], createdAt: new Date()
        }))
        const firstMeeting = await formatter.toExtractionPayload([...messages].reverse(), 'new-preset')
        assert.match(firstMeeting.input, /U1（统一名称：主账号，当前称呼：群名片1）/)
        const extraction = await formatter.toExtractionPayload(messages, presetId)
        assert.match(extraction.input, /U2（统一名称：主账号，当前称呼：群名片1）/)
        assert.equal(extraction.sourceOriginMessages[1].speakerLabel, '群名片1')
        assert.match(await formatter.renderRecall(messages, presetId), /主账号（当前称呼：群名片1）/)
        const turn = await repo.userProfiles.resolveTurn(presetId, new Map(messages.map(m => [
            m.speakerKey, { name: m.speakerLabel, userId: m.identity.speakerId }
        ])))
        assert.deepEqual(turn.keys, [person.speakerKey])
        const backup = await repo.exportPresetData(presetId)
        await service.unlinkAccount(b.platform, b.user)
        await ctx.parallel('chatluna/identity-change')
        const split = await people()
        assert.equal(split.length, 2)
        assert.equal(split.find(p => p.accounts[0].platform === 'discord')!.speakerLabel, other.speakerLabel)
        const both = split.map(p => p.speakerKey).sort()
        assert.deepEqual(await keys(shared.id), both)
        assert.deepEqual(await keys(archived.id), both)
        assert.deepEqual((await repo.listActiveMemorySpeakerLinks(presetId, both)).map(l => l.memoryId), [shared.id, shared.id])
        assert.deepEqual((await profiles()).map(p => p.content), [merged.content, merged.content])
        await repo.importPresetData(presetId, backup)
        assert.deepEqual(await keys(shared.id), both)
        assert.equal((await profiles()).length, 2)
        await service.linkAccount(b, a)
        await ctx.parallel('chatluna/identity-change')
        assert.equal((await people()).length, 1)
        assert.deepEqual((await profiles()).map(p => p.content), [merged.content])
        assert.equal((await repo.listEntriesByPreset(presetId)).length, 2)
        await hook.dispose()
    })
})

it('merges distinct profiles once and keeps both original texts on model failure', async () => {
    await withLivingMemoryRepository(async (ctx, repo) => {
        await ctx.plugin(identity)
        await ctx.chatluna_identity.linkAccount(b, a)
        await repo.registerSpeakers(presetId, [other, primary])
        const people = await repo.listPresetSpeakers(presetId)
        const profiles = people.map(p => ({ ...p, content: p.speakerLabel + '的画像' }))
        const chat = async () => ({ text: '合并结果' })
        const merge = async (send: typeof chat) => {
            const context = { chatluna: { chat: send }, logger: { warn() {} } } as unknown as typeof ctx
            return planIdentities(context, 'test:model', { people, profiles }, ctx.chatluna_identity)
        }
        assert.deepEqual((await merge(chat)).profiles.map(p => p.content), ['合并结果'])
        const failed = await merge(async () => { throw new Error('offline') })
        assert.match(failed.profiles[0].content, /主账号的画像[\s\S]+小号的画像/)
    })
})
