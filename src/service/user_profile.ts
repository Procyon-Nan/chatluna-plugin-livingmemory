import { PresetTasks } from './workflows/preset_tasks.ts'
import { ModelError } from '@chatluna/ai'
import type { Context } from 'cordis'
import type {
    TurnSpeaker,
    MemoryEntryWithSource,
    PresetPersonaResolver,
    UserProfileRecord
} from '../contracts/memory.ts'
import type {
    LivingMemoryConfig,
    UserProfileMemoryRepository,
    UserProfileRepository
} from '../contracts/workflows.ts'
import { resolvePresetAssistantLabel, type ExtractionRecorder } from './memory/helpers.ts'
import { DEFAULT_MEMORY_IMPORTANCE } from './memory/entry_fields.ts'
import { UserProfileTrace } from './workflows/user_profile_trace.ts'
import { toError } from './shared/utils.ts'
import { userProfileResultTool } from './prompts/memory_tools.ts'
import { buildUserProfilePrompts } from './prompts/user_profile.ts'
import { invokeStructuredOutput } from './workflows/structured_output.ts'
import { normalizeSpeakerKeys } from './memory/speaker_identity.ts'
import type { SerialTaskQueue } from './shared/serial_task_queue.ts'

export const normalizeManualUserProfileContent = (content: string) => {
    const normalized = content.trim()
    if (normalized.length === 0) {
        throw new RangeError('用户画像正文不能为空。')
    }
    return normalized
}

type LivingMemoryUserProfileConfig = Pick<
    LivingMemoryConfig,
    'userProfileMemoryLimit' | 'mainModel'
>

interface ProfileOptions {
    memoryIds?: string[] | undefined
    trace?: UserProfileTrace | undefined
}

export interface UserProfileGenerationResult {
    generated: number
    detail: string
}

export interface UserProfileGroup {
    speakerKey: string
    speakerLabel: string
    entries: MemoryEntryWithSource[]
    incremental: boolean
    matchedEntryCount: number
    existingProfile: UserProfileRecord | undefined
}

export type UserProfileOutcome =
    | { action: 'generated'; reason: string; content: string }
    | { action: 'kept' | 'deferred' | 'failed'; reason: string }

/** 送入画像的记忆优先级：重要度降序，同重要度取更新更晚者。 */
const compareEntriesByProfilePriority = (
    left: MemoryEntryWithSource,
    right: MemoryEntryWithSource
) =>
    (right.importance ?? DEFAULT_MEMORY_IMPORTANCE) - (left.importance ?? DEFAULT_MEMORY_IMPORTANCE) ||
    +right.updatedAt - +left.updatedAt

export class LivingMemoryUserProfileService {
    readonly tasks = new PresetTasks()

    constructor(
        private readonly ctx: Context,
        private readonly config: LivingMemoryUserProfileConfig,
        private readonly repository: UserProfileRepository &
            UserProfileMemoryRepository,
        private readonly presetPersona: PresetPersonaResolver,
        private readonly queue: SerialTaskQueue
    ) {}

    async regenerate(
        presetId: string,
        speakerKeys?: string[],
        options: ProfileOptions = {}
    ): Promise<UserProfileGenerationResult> {
        return this.tasks.run(presetId, signal => this.queue.run(presetId, async () => {
            signal.throwIfAborted()
            return this.generate(presetId, speakerKeys, signal, options)
        }))
    }

    queueGeneration(presetId: string, memoryIds?: string[], record?: ExtractionRecorder) {
        if (this.tasks.blocked(presetId) || memoryIds?.length === 0) return
        const trace = record && new UserProfileTrace(record({ title: '用户画像更新' }))
        void this.regenerate(presetId, undefined, { memoryIds, trace }).then(() => {
            void trace?.finish()
        }, error => {
            const cancelled = this.tasks.blocked(presetId)
            void trace?.finish(toError(error).message, cancelled)
            if (!cancelled) this.ctx.logger.error(`人物画像生成失败，预设 ${presetId} %o`, error)
        })
    }

    async stop() {
        await this.tasks.stop('人物画像服务正在停止。')
    }

    private async generate(
        presetId: string,
        speakerKeys: string[] | undefined,
        signal: AbortSignal,
        { memoryIds, trace }: ProfileOptions
    ): Promise<UserProfileGenerationResult> {
        const incremental = memoryIds !== undefined
        const changed = incremental ? await this.loadMemoryGroups(presetId, memoryIds) : undefined
        if (changed?.size === 0) return { generated: 0, detail: '没有涉及用户的活跃记忆' }

        const speakers = await this.repository.listPresetSpeakers(presetId, changed && [...changed.keys()])
        const speakerByKey = new Map(speakers.map(speaker => [speaker.speakerKey, speaker]))
        const memoryGroups = changed ?? await this.loadHistory(
            presetId, speakerKeys ? normalizeSpeakerKeys(speakerKeys) : [...speakerByKey.keys()]
        )
        if (!memoryGroups.size) return { generated: 0, detail: '符合条件的用户：0 人' }

        const profiles = await this.repository.listUserProfilesBySpeakerKeys(presetId, [...memoryGroups.keys()])
        const existing = new Map(profiles.map(profile => [profile.speakerKey, profile]))
        const profileGroups: UserProfileGroup[] = []
        for (const [speakerKey, entries] of memoryGroups) {
            const speaker = speakerByKey.get(speakerKey)!
            profileGroups.push({
                speakerKey,
                speakerLabel: speaker.speakerLabel,
                existingProfile: existing.get(speakerKey),
                matchedEntryCount: entries.length,
                incremental,
                entries: incremental
                    ? entries
                    : entries.sort(compareEntriesByProfilePriority).slice(0, this.config.userProfileMemoryLimit)
            })
        }
        profileGroups.sort((left, right) =>
            right.matchedEntryCount - left.matchedEntryCount ||
            this.latestTimestamp(right.entries) - this.latestTimestamp(left.entries)
        )
        const assistantLabel = resolvePresetAssistantLabel(this.ctx, presetId)
        // 主模型不可用时整次生成失败，不逐个说话者记录失败。
        await this.ctx.ai.chat(this.config.mainModel).bind({ signal })
        signal.throwIfAborted()
        const presetPrompt =
            await this.presetPersona.resolveOrGenerateCardText(presetId)
        const matchedEntryCount = profileGroups.reduce(
            (sum, group) => sum + group.matchedEntryCount,
            0
        )
        const selectedEntryCount = profileGroups.reduce(
            (sum, group) => sum + group.entries.length,
            0
        )
        const counts = { generated: 0, kept: 0, deferred: 0, failed: 0 }

        for (const group of profileGroups) {
            signal.throwIfAborted()
            let outcome: UserProfileOutcome
            try {
                outcome = await this.generateProfileForGroup(
                    presetId, group, assistantLabel, presetPrompt,
                    signal, trace
                )
            } catch (error) {
                signal.throwIfAborted()
                trace?.result(group, { action: 'failed', reason: toError(error).message }, speakerByKey)
                throw error
            }
            counts[outcome.action]++
            trace?.result(group, outcome, speakerByKey)
        }

        return {
            generated: counts.generated,
            detail: [
                `更新画像：${counts.generated} 人`,
                `预设用户：${speakers.length} 人`,
                `符合条件：${profileGroups.length} 人`,
                `关联记忆：${matchedEntryCount} 条`,
                `选用记忆：${selectedEntryCount} 条`,
                `暂不生成：${counts.deferred} 人`,
                `保持原样：${counts.kept} 人`,
                `失败：${counts.failed} 人`
            ].join(' ')
        }
    }

    private async loadHistory(presetId: string, keys: string[]) {
        const links = await this.repository.listActiveMemorySpeakerLinks(presetId, keys)
        const ids = [...new Set(links.map(link => link.memoryId))]
        return this.loadMemoryGroups(presetId, ids, new Set(keys))
    }

    private async loadMemoryGroups(presetId: string, memoryIds: string[], selected?: Set<string>) {
        const groups = new Map<string, MemoryEntryWithSource[]>()
        const entries = await this.repository.getEntriesWithSources(presetId, memoryIds)
        for (const entry of entries) {
            if (entry.status !== 'active') continue
            for (const key of entry.speakerKeys) {
                if (selected && !selected.has(key)) continue
                const group = groups.get(key)
                if (group) group.push(entry)
                else groups.set(key, [entry])
            }
        }
        return groups
    }

    private latestTimestamp(entries: MemoryEntryWithSource[]) {
        return Math.max(...entries.map((entry) => +entry.updatedAt))
    }

    private async generateProfileForGroup(
        presetId: string,
        group: UserProfileGroup,
        assistantLabel: string,
        presetPrompt: string,
        signal: AbortSignal,
        trace?: UserProfileTrace
    ): Promise<UserProfileOutcome> {
        const prompts = buildUserProfilePrompts({
            assistantLabel,
            presetPrompt,
            group
        })
        let structuredResult
        try {
            structuredResult = await invokeStructuredOutput({
                ctx: this.ctx,
                model: this.config.mainModel,
                trace,
                tool: userProfileResultTool,
                ...prompts,
                signal,
                validateResult: ({ action, content }) => {
                    if (action === 'update' && content === undefined) {
                        return 'action 为 update 时必须提交 content，填写完整的新人物画像正文'
                    }
                }
            })
        } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof ModelError)) throw error
            this.ctx.logger.warn(`人物画像处理失败，预设 ${presetId}，人物 ${group.speakerLabel}，模型调用失败 %o`, error)
            return { action: 'failed', reason: error.message }
        }

        if (structuredResult.parseError !== null) {
            this.ctx.logger.warn(`人物画像处理失败，预设 ${presetId}，人物 ${group.speakerLabel}，${structuredResult.parseError}`)
            return { action: 'failed', reason: structuredResult.parseError }
        }

        signal.throwIfAborted()
        const decision = structuredResult.value
        if (decision.action === 'keep') {
            return { action: group.existingProfile ? 'kept' : 'deferred', reason: decision.reason }
        }

        const content = decision.content!.replace(/\s+/gu, ' ')
        await this.repository.replaceUserProfile(presetId, {
            speakerKey: group.speakerKey,
            speakerLabel: group.speakerLabel,
            content
        })
        return { action: 'generated', reason: decision.reason, content }
    }

    async renderForSpeakers(presetId: string, speakers: ReadonlyMap<string, TurnSpeaker>) {
        const profiles = await this.repository.listUserProfilesBySpeakerKeys(presetId, [...speakers.keys()])
        return profiles
            .filter(profile => profile.content.trim())
            .map(profile => {
                const { name, userId } = speakers.get(profile.speakerKey)!
                return `## ${name || profile.speakerLabel}#${userId} 的人物画像\n${profile.content}`
            })
            .join('\n\n')
    }
}
