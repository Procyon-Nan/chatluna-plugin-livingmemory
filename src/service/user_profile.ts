import { PresetTasks } from './workflows/preset_tasks.ts'
import { ModelError } from '@chatluna/ai'
import type { Context } from 'cordis'
import type {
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
import { UserProfileTrace } from './workflows/user_profile_trace.ts'
import { toError } from './shared/utils.ts'
import { userProfileResultTool } from './prompts/memory_tools.ts'
import { buildUserProfilePrompts } from './prompts/user_profile.ts'
import { invokeStructuredOutput } from './workflows/structured_output.ts'
import { formatLogScope, type LivingMemoryLogger } from './logging/logger.ts'
import { normalizeSpeakerKeys } from './memory/speaker_identity.ts'
import { SerialTaskQueue } from './shared/serial_task_queue.ts'

export const normalizeManualUserProfileContent = (content: string) => {
    const normalized = content.trim()
    if (normalized.length === 0) {
        throw new RangeError('用户画像正文不能为空。')
    }
    return normalized
}

type LivingMemoryUserProfileConfig = Pick<
    LivingMemoryConfig,
    | 'userProfileMinMemoryCount'
    | 'userProfileMemoryLimit'
    | 'mainModel'
>

export interface UserProfileGenerationResult {
    generated: number
    detail: string
}

export interface UserProfileGroup {
    speakerKey: string
    speakerLabel: string
    entries: MemoryEntryWithSource[]
    matchedEntryCount: number
    existingProfile?: UserProfileRecord
}

export type UserProfileOutcome =
    | { action: 'generated'; reason: string; content: string }
    | { action: 'kept' | 'failed'; reason: string }

/** 送入画像的记忆优先级：重要度降序，同重要度取更新更晚者。 */
const compareEntriesByProfilePriority = (
    left: MemoryEntryWithSource,
    right: MemoryEntryWithSource
) =>
    (right.importance ?? 0.5) - (left.importance ?? 0.5) ||
    +right.updatedAt - +left.updatedAt

export class LivingMemoryUserProfileService {
    readonly tasks = new PresetTasks()
    private readonly queue = new SerialTaskQueue()
    constructor(
        private readonly ctx: Context,
        private readonly config: LivingMemoryUserProfileConfig,
        private readonly repository: UserProfileRepository &
            UserProfileMemoryRepository,
        private readonly logger: LivingMemoryLogger,
        private readonly presetPersona: PresetPersonaResolver
    ) {}

    async regenerate(
        presetId: string,
        speakerKeys?: string[],
        options: { force?: boolean; trace?: UserProfileTrace | undefined } = {}
    ): Promise<UserProfileGenerationResult> {
        return this.tasks.run(presetId, signal => this.queue.run(presetId, async () => {
            signal.throwIfAborted()
            this.logger.diagnosticSummary(() => ({
                event: '人物画像生成开始',
                detail: `预设：${presetId}`
            }))
            const result = await this.generate(
                presetId,
                speakerKeys,
                signal,
                options.force === true,
                options.trace
            )
            this.logger.diagnosticSummary(() => ({
                event: '人物画像生成结束',
                detail: `预设：${presetId}; ${result.detail}`
            }))
            return result
        }))
    }

    queueGeneration(presetId: string, speakerKeys?: string[], record?: ExtractionRecorder) {
        if (this.tasks.blocked(presetId)) return
        const trace = record && new UserProfileTrace(record({ title: '用户画像' }))
        void this.regenerate(presetId, speakerKeys, { trace }).then(() => {
            void trace?.finish()
        }, error => {
            void trace?.finish(toError(error).message, this.tasks.blocked(presetId))
            this.logger.summary(
                '人物画像生成失败',
                `预设：${presetId}`,
                'error',
                error
            )
        })
    }

    async stop() {
        await this.tasks.stop('人物画像服务正在停止。')
    }

    private async generate(
        presetId: string,
        speakerKeys: string[] | undefined,
        signal: AbortSignal,
        force: boolean,
        trace?: UserProfileTrace
    ): Promise<UserProfileGenerationResult> {
        const runLogger = this.logger.with({ presetId })
        const speakers = await this.repository.listPresetSpeakers(presetId)
        const speakerByKey = new Map(speakers.map(speaker => [speaker.speakerKey, speaker]))
        const keys = normalizeSpeakerKeys(speakerKeys ?? [...speakerByKey.keys()])
        const memoryGroups = await this.loadMemoryGroups(presetId, keys)
        const profileGroups: UserProfileGroup[] = []
        const minimum = this.config.userProfileMinMemoryCount
        for (const speakerKey of keys) {
            const speaker = speakerByKey.get(speakerKey)
            const entries = memoryGroups.get(speakerKey) ?? []
            if (speaker?.speakerId == null || speaker.platform == null) {
                trace?.skip(speaker?.speakerLabel ?? speakerKey, entries.length, '缺少平台用户信息')
                continue
            }
            if (entries.length < minimum) {
                trace?.skip(speaker.speakerLabel, entries.length, `未达到 ${minimum} 条记忆的门槛`)
                continue
            }
            profileGroups.push({
                speakerKey,
                speakerLabel: speaker.speakerLabel,
                matchedEntryCount: entries.length,
                entries: entries.sort(compareEntriesByProfilePriority).slice(0, this.config.userProfileMemoryLimit)
            })
        }
        if (profileGroups.length === 0) {
            return {
                generated: 0,
                detail: `符合条件的用户：0 人，每人至少需要 ${minimum} 条关联记忆`
            }
        }

        const existingProfiles =
            await this.repository.listUserProfilesBySpeakerKeys(
                presetId,
                profileGroups.map((group) => group.speakerKey)
            )
        const existingProfileByKey = new Map(
            existingProfiles.map(profile => [profile.speakerKey, profile])
        )
        const pendingGroups: UserProfileGroup[] = []
        for (const group of profileGroups) {
            const existing = existingProfileByKey.get(group.speakerKey)
            if (existing) group.existingProfile = existing
            if (force || !this.isProfileUpToDate(group)) pendingGroups.push(group)
            else trace?.skip(group.speakerLabel, group.matchedEntryCount, '画像已是最新')
        }
        if (pendingGroups.length === 0) {
            return {
                generated: 0,
                detail: `画像已是最新：${profileGroups.length} 人`
            }
        }

        pendingGroups.sort((left, right) =>
            right.matchedEntryCount - left.matchedEntryCount ||
            this.latestTimestamp(right.entries) - this.latestTimestamp(left.entries)
        )
        const assistantLabel = resolvePresetAssistantLabel(this.ctx, presetId)
        // 主模型不可用时整次生成失败，不逐个说话者记录失败。
        await this.ctx.ai.chat(this.config.mainModel).bind()
        signal.throwIfAborted()
        const presetPrompt =
            await this.presetPersona.resolveOrGenerateCardText(presetId)
        const matchedEntryCount = profileGroups.reduce(
            (sum, group) => sum + group.matchedEntryCount,
            0
        )
        const selectedEntryCount = pendingGroups.reduce(
            (sum, group) => sum + group.entries.length,
            0
        )
        const counts = { generated: 0, kept: 0, failed: 0 }

        for (const group of pendingGroups) {
            signal.throwIfAborted()
            let outcome: UserProfileOutcome
            try {
                outcome = await this.generateProfileForGroup(
                    presetId, group, assistantLabel, presetPrompt,
                    runLogger.with({ speaker: group.speakerLabel, speakerKey: group.speakerKey }),
                    signal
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
                `每人最低记忆数：${this.config.userProfileMinMemoryCount} 条`,
                `已是最新：${profileGroups.length - pendingGroups.length} 人`,
                `保持原样：${counts.kept} 人`,
                `失败：${counts.failed} 人`
            ].join(' ')
        }
    }

    /**
     * 按用户收集活跃记忆。门槛只按实际读取到的活跃记忆数
     * 判定：关联索引与记忆读取是两次查询，索引行可能指向期间已归档或已删除的
     * 记忆，索引行数不能代表送入模型的记忆条数。
     */
    private async loadMemoryGroups(
        presetId: string,
        speakerKeys: string[]
    ) {
        const links = await this.repository.listActiveMemorySpeakerLinks(
            presetId,
            speakerKeys
        )
        const activeEntryById = new Map(
            (
                await this.repository.getEntriesWithSources(presetId, [
                    ...new Set(links.map((link) => link.memoryId))
                ])
            )
                .filter((entry) => entry.status === 'active')
                .map((entry) => [entry.id, entry] as const)
        )
        const entriesBySpeakerKey = new Map<string, MemoryEntryWithSource[]>()
        for (const link of links) {
            const entry = activeEntryById.get(link.memoryId)
            if (entry?.speakerKeys.includes(link.speakerKey) !== true) {
                continue
            }

            const entries = entriesBySpeakerKey.get(link.speakerKey)
            if (entries == null) {
                entriesBySpeakerKey.set(link.speakerKey, [entry])
            } else {
                entries.push(entry)
            }
        }

        return entriesBySpeakerKey
    }

    private latestTimestamp(entries: MemoryEntryWithSource[]) {
        return Math.max(...entries.map((entry) => +entry.updatedAt))
    }

    /** 按上次审阅的记忆集合与更新时间跳过相同输入；WebUI 重新生成直接略过此判断。 */
    private isProfileUpToDate(group: UserProfileGroup) {
        const existingProfile = group.existingProfile
        if (existingProfile == null) {
            return false
        }

        const sourceMemoryIds = new Set(existingProfile.sourceMemoryIds)
        return (
            sourceMemoryIds.size === group.entries.length &&
            group.entries.every((entry) => sourceMemoryIds.has(entry.id)) &&
            +existingProfile.updatedAt > this.latestTimestamp(group.entries)
        )
    }

    private async generateProfileForGroup(
        presetId: string,
        group: UserProfileGroup,
        assistantLabel: string,
        presetPrompt: string,
        logger: LivingMemoryLogger,
        signal: AbortSignal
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
                tool: userProfileResultTool,
                ...prompts,
                signal,
                validateResult: ({ action, content }) => {
                    if (action === 'update' && content === undefined) {
                        return 'action 为 update 时必须提交 content，填写完整的新人物画像正文'
                    }
                    if (action === 'keep' && group.existingProfile == null) {
                        return '当前尚无人物画像，不能使用 keep，必须使用 update 生成画像'
                    }
                },
                logging: { logger, stage: 'user-profile' }
            })
        } catch (error) {
            signal.throwIfAborted()
            if (!(error instanceof ModelError)) throw error
            logger.summary(
                '人物画像处理失败',
                (fields) =>
                    `${formatLogScope(fields)}; 人物：${group.speakerLabel}; 原因：模型调用失败`,
                'warn',
                error
            )
            return { action: 'failed', reason: error.message }
        }

        if (structuredResult.parseError !== null) {
            logger.summary(
                '人物画像处理失败',
                (fields) =>
                    `${formatLogScope(fields)}; 人物：${group.speakerLabel}; 原因：${structuredResult.parseError}`,
                'warn'
            )
            return { action: 'failed', reason: structuredResult.parseError }
        }

        signal.throwIfAborted()
        const decision = structuredResult.value
        const sourceMemoryIds = group.entries.map((entry) => entry.id)
        if (decision.action === 'keep') {
            // validateResult 已拒绝无画像时的 keep。记下本次输入，同一组记忆
            // 下次被 isProfileUpToDate 判为最新，不再重复询问模型。
            await this.repository.markUserProfileReviewed(
                group.existingProfile!.id,
                sourceMemoryIds
            )
            logger.diagnosticSummary((fields) => ({
                event: '人物画像保持原样',
                detail: `${formatLogScope(fields)}; 用户：${group.speakerLabel}; 原因：${decision.reason}`
            }))
            return { action: 'kept', reason: decision.reason }
        }

        const content = decision.content!.replace(/\s+/gu, ' ')
        await this.repository.replaceUserProfile(presetId, {
            speakerKey: group.speakerKey,
            speakerLabel: group.speakerLabel,
            content,
            sourceMemoryIds
        })
        logger.diagnosticSummary((fields) => ({
            event: '人物画像已更新',
            detail: `${formatLogScope(fields)}; 用户：${group.speakerLabel}; 原因：${decision.reason}`
        }))
        return { action: 'generated', reason: decision.reason, content }
    }

    async renderForSpeakers(presetId: string, speakerKeys: string[]) {
        const profiles = await this.repository.listUserProfilesBySpeakerKeys(presetId, speakerKeys)
        return profiles
            .filter(profile => profile.content.trim())
            .map(profile => `## ${profile.speakerLabel}的人物画像\n${profile.content}`)
            .join('\n\n')
    }
}
