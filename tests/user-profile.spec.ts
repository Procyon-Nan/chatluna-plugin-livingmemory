import assert from 'node:assert/strict'
import { createResultToolChat } from './workflow-test-utils.ts'
import type { Context } from 'cordis'
import { LivingMemoryLogger } from '../src/service/logging/logger.ts'
import type {
    MemoryEntryWithSource,
    UserProfileInput,
    UserProfileRecord
} from '../src/contracts/memory.ts'
import type {
    UserProfileMemoryRepository,
    UserProfileRepository
} from '../src/contracts/workflows.ts'
import {
    LivingMemoryUserProfileService,
    normalizeManualUserProfileContent
} from '../src/service/user_profile.ts'

const now = new Date('2026-07-16T00:00:00.000Z')
const memory: MemoryEntryWithSource = {
    id: 'memory-1',
    presetId: 'preset-1',
    speakerKeys: ['张三'],
    type: 'fact',
    status: 'active',
    content: '张三正在准备考试。',
    keywords: ['张三', '准备考试'],
    summary: '张三正在准备考试',
    sentiment: '关心',
    importance: 0.7,
    sourceConversationId: 'conversation-1',
    sourceLabel: '来源 · unknown',
    sourceOrigins: [],
    createdAt: now,
    updatedAt: now
}

const createHarness = (
    options: {
        debug?: boolean
        presetId?: string
        presets?: Record<string, { name: string }>
        speakerLabel?: string
        speakerAliases?: string[]
        userProfileMinMemoryCount?: number
        memories?: MemoryEntryWithSource[]
        userProfileMemoryLimit?: number
        existingSourceMemoryIds?: string[]
        existingProfileUpdatedAt?: Date
    } = {}
) => {
    const savedProfiles: UserProfileInput[] = []
    const reviewedProfiles: { profileId: string; sourceMemoryIds: string[] }[] =
        []
    const debugMessages: string[] = []
    const existingProfiles: UserProfileRecord[] = []
    if (options.existingSourceMemoryIds != null) {
        existingProfiles.push({
            id: 'profile-1',
            presetId: options.presetId ?? 'preset-1',
            speakerKey: '张三',
            speakerLabel: options.speakerLabel ?? '张三',
            content: '旧画像',
            sourceMemoryIds: options.existingSourceMemoryIds,
            createdAt: now,
            updatedAt: options.existingProfileUpdatedAt ?? now
        })
    }
    const memories = options.memories ?? [memory]
    const repository: UserProfileRepository & UserProfileMemoryRepository = {
        getEntriesWithSources: async () => memories,
        listActiveMemorySpeakerLinks: async () => memories.map(entry => ({ speakerKey: '张三', memoryId: entry.id })),
        listPresetSpeakers: async () => [
            {
                id: 'speaker-1',
                presetId: 'preset-1',
                speakerKey: '张三',
                speakerLabel: options.speakerLabel ?? '张三',
                speakerAliases: options.speakerAliases ?? ['张三'],
                speakerId: 'user-1',
                platform: 'test',
                createdAt: now,
                updatedAt: now
            }
        ],
        upsertPresetSpeaker: async () => {},
        listUserProfilesByPreset: async () => existingProfiles,
        listUserProfilesBySpeakerKeys: async () => existingProfiles,
        replaceUserProfile: async (_presetId, profile) => {
            savedProfiles.push(profile)
        },
        markUserProfileReviewed: async (profileId, sourceMemoryIds) => {
            reviewedProfiles.push({ profileId, sourceMemoryIds })
        },
        deleteUserProfile: async () => {}
    }
    let pending: unknown[] = []
    const { chat, calls: invocations } = createResultToolChat('living_memory_user_profile_result', () => pending.shift())

    const ctx = {
        ai: { chat: () => ({ bind: async () => ({}) }) },
        presets: { get: (id: string) => options.presets?.[id] },
        chatluna: { chat }
    } as unknown as Context
    const service = new LivingMemoryUserProfileService(
        ctx,
        {
            mainModel: 'test-model',
            userProfileMinMemoryCount: options.userProfileMinMemoryCount ?? 1,
            userProfileMemoryLimit: options.userProfileMemoryLimit ?? 20
        },
        repository,
        new LivingMemoryLogger(
            {
                info: (message: unknown) => debugMessages.push(String(message)),
                warn: () => {},
                error: () => {}
            } as never,
            () => options.debug ?? true
        ),
        { resolveOrGenerateCardText: async () => '你是测试角色。' }
    )

    return {
        service, repository, existingProfiles, savedProfiles,
        reviewedProfiles,
        debugMessages,
        invocations,
        automatic: (responses: unknown[]) => new Promise<{ status: string; summary: string }>(resolve => {
            pending = [...responses]
            service.queueGeneration('preset-1', ['张三'], ({ title }) => {
                assert.equal(title, '用户画像')
                return {
                    async call() {}, async result() {},
                    async end(event) { resolve({ status: event.status, summary: event.summary! }) }
                }
            })
        }),
        run: async (responses: unknown[]) => {
            pending = [...responses]
            const result = await service.regenerate(
                options.presetId ?? 'preset-1',
                [memory.speakerKeys[0]]
            )
            return { result }
        }
    }
}

it('renders the returned profiles in order and omits empty content', async () => {
    const { service, existingProfiles } = createHarness({ existingSourceMemoryIds: [] })
    const first = existingProfiles[0]
    existingProfiles.unshift({ ...first, speakerKey: 'b', speakerLabel: '小林', content: '喜欢摄影' },
        { ...first, speakerKey: 'c', content: ' ' })
    assert.equal(await service.renderForSpeakers('preset-1', ['b', 'c', '张三']),
        '## 小林的人物画像\n喜欢摄影\n\n## 张三的人物画像\n旧画像')
})

it('accepts manual user profile content without a length limit', () => {
    assert.equal(normalizeManualUserProfileContent('  手工画像  '), '手工画像')
    assert.throws(() => normalizeManualUserProfileContent('  '), /不能为空/u)
    assert.equal(
        normalizeManualUserProfileContent('甲'.repeat(301)),
        '甲'.repeat(301)
    )
})

it('matches Dream memories through a stable user identity old nickname', async () => {
    const harness = createHarness({
        speakerLabel: '新昵称',
        speakerAliases: ['张三', '新昵称']
    })
    const { result } = await harness.run([
        createProfileCall('我知道该用户正在准备考试。')
    ])

    assert.equal(result.generated, 1)
    assert.equal(harness.savedProfiles[0].speakerLabel, '新昵称')
})

it('skips profile generation below the active memory threshold', async () => {
    const harness = createHarness({ userProfileMinMemoryCount: 2 })
    const { result } = await harness.run([createProfileCall('不应生成。')])

    assert.equal(result.generated, 0)
    assert.equal(harness.invocations.length, 0)
})

it('skips regeneration when the profile input is unchanged', async () => {
    const harness = createHarness({
        existingSourceMemoryIds: [memory.id],
        existingProfileUpdatedAt: new Date(+now + 1)
    })
    const { result } = await harness.run([createProfileCall('不应生成。')])

    assert.equal(result.generated, 0)
    assert.equal(harness.invocations.length, 0)
    assert.equal(harness.savedProfiles.length, 0)
})

it('regenerates when the profile is not newer than its memories', async () => {
    const harness = createHarness({
        existingSourceMemoryIds: [memory.id],
        existingProfileUpdatedAt: now
    })
    const { result } = await harness.run([createProfileCall()])

    assert.equal(result.generated, 1)
    assert.equal(harness.invocations.length, 1)
    assert.match(result.detail, /已是最新：0 人/u)
})

const profileContent = '我知道张三正在准备考试。'

const createProfileCall = (content = profileContent) => ({
    action: 'update',
    content,
    reason: '记忆中有新的事实'
})

const createKeepCall = () => ({
    action: 'keep',
    reason: '旧画像已涵盖这些记忆'
})

it('traces only selected memories and the saved profile change', async () => {
    const h = createHarness({
        memories: [{ ...memory, id: 'low', importance: 0.1, content: '低优先级记忆' }, memory],
        userProfileMemoryLimit: 1,
        existingSourceMemoryIds: []
    })
    const { status, summary } = await h.automatic([createProfileCall()])
    assert.equal(status, 'ok')
    assert.match(summary, /张三 · 更新画像.*关联记忆 2 条 · 本次使用 1 条.*张三正在准备考试。/su)
    assert.ok(summary.includes('**关联用户**：张三'))
    assert.ok(summary.includes('\\- 旧画像  \n\\+ ' + profileContent))
    assert.doesNotMatch(summary + h.invocations[0].prompt, /低优先级记忆/u)
})

it('preserves model inputs and the user when saving a profile fails', async () => {
    const h = createHarness()
    h.repository.replaceUserProfile = async () => { throw new Error('write failed') }
    const { status, summary } = await h.automatic([createProfileCall()])
    assert.equal(status, 'error')
    assert.match(summary, /张三 · 失败.*张三正在准备考试。.*write failed/su)
})

it('distinguishes skipped profiles, creation, model review and failed decisions', async () => {
    const below = await createHarness({ userProfileMinMemoryCount: 2 }).automatic([])
    assert.equal(below.status, 'skipped')
    assert.match(below.summary, /未达到 2 条记忆的门槛.*关联记忆 1 条 · 本次使用 0 条/su)
    const current = await createHarness({ existingSourceMemoryIds: [memory.id], existingProfileUpdatedAt: new Date(+now + 1) }).automatic([])
    assert.match(current.summary, /画像已是最新/u)
    assert.ok((await createHarness().automatic([createProfileCall()])).summary.includes('**新增画像**  \n\\+ ' + profileContent))
    const kept = await createHarness({ existingSourceMemoryIds: [] }).automatic([createKeepCall()])
    assert.ok(kept.summary.includes(createKeepCall().reason))
    const failed = await createHarness().automatic(Array(3).fill(createKeepCall()))
    assert.equal(failed.status, 'error')
    assert.match(failed.summary, /张三 · 失败/u)
})

it('passes user profile rules and memory data through prompts', async () => {
    const harness = createHarness()

    await harness.run([createProfileCall()])

    assert.equal(harness.invocations.length, 1)
    const { system, prompt } = harness.invocations[0]
    assert.match(system, /<output_contract>/u)
    assert.match(system, /<update_rules>/u)
    assert.match(system, /<preset_context>/u)
    assert.match(system, /你是preset-1，你正在维护张三的人物画像/u)
    assert.match(system, /张三的关系视角，使用第三人称/u)
    assert.doesNotMatch(system, /张三正在准备考试/u)
    assert.match(prompt, /<user_profile_input>/u)
    assert.doesNotMatch(prompt, /<assistant_label>/u)
    assert.doesNotMatch(prompt, /<speaker_label>/u)
    assert.doesNotMatch(prompt, /<preset_context>/u)
    assert.doesNotMatch(prompt, /<existing_source_memory_ids>/u)
    assert.match(prompt, /<memory_entries>/u)
    assert.match(prompt, /张三正在准备考试/u)
})

it('keeps user profile payloads out of logs when debug is disabled', async () => {
    const harness = createHarness({ debug: false })
    await harness.run([createProfileCall()])

    assert.ok(
        harness.debugMessages.every(
            (message) =>
                !message.includes(memory.content) &&
                !message.includes(profileContent)
        )
    )
})

it('uses the preset display name as the user profile assistant label', async () => {
    const harness = createHarness({
        presetId: 'preset-character',
        presets: { 'preset-character': { name: '角色甲' } }
    })

    await harness.run([createProfileCall()])

    const { system, prompt } = harness.invocations[0]
    assert.match(system, /你是角色甲，/u)
    assert.doesNotMatch(prompt, /<assistant_label>/u)
})

it('does not rewrite or truncate generated user profile content', async () => {
    const harness = createHarness({
        existingSourceMemoryIds: ['memory-old']
    })
    const content = `张三的人物画像：${'甲'.repeat(301)}`
    const { result } = await harness.run([createProfileCall(content)])

    assert.equal(result.generated, 1)
    assert.equal(harness.savedProfiles.length, 1)
    assert.equal(harness.savedProfiles[0]?.content, content)
    assert.deepEqual(harness.savedProfiles[0]?.sourceMemoryIds, ['memory-1'])
})

it('records the reviewed input when the model chooses keep', async () => {
    const harness = createHarness({
        existingSourceMemoryIds: ['memory-old']
    })
    const { result } = await harness.run([createKeepCall()])

    assert.equal(result.generated, 0)
    assert.equal(harness.savedProfiles.length, 0)
    assert.deepEqual(harness.reviewedProfiles, [
        { profileId: 'profile-1', sourceMemoryIds: ['memory-1'] }
    ])
    assert.match(result.detail, /保持原样：1 人/u)
    assert.match(result.detail, /失败：0 人/u)
})

it('does not overwrite or mark a profile reviewed from a JSON text reply', async () => {
    const harness = createHarness({ existingSourceMemoryIds: ['memory-old'] })
    const { result } = await harness.run(Array(3).fill(JSON.stringify(createProfileCall('无效的新画像'))))
    assert.equal(result.generated, 0)
    assert.match(result.detail, /失败：1 人/u)
    assert.equal(harness.savedProfiles.length, 0)
    assert.equal(harness.reviewedProfiles.length, 0)
})

it('rejects keep without an existing profile and retries for an update', async () => {
    const harness = createHarness()
    const { result } = await harness.run([
        createKeepCall(),
        createProfileCall(profileContent)
    ])

    assert.equal(result.generated, 1)
    assert.equal(harness.invocations.length, 2)
    assert.equal(harness.savedProfiles[0]?.content, profileContent)
    assert.equal(harness.reviewedProfiles.length, 0)
})
