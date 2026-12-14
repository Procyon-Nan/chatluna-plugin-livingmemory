import { modelMemoryIds, withModelMemoryIds, type MemoryIdSource } from '../../../memory/model_ids.ts'
import type {} from '@chatluna/ai-runtime/ops'
import type { Context } from 'cordis'
import type { PresetSpeakerRecord } from '../../../../contracts/memory.ts'
import type { LivingMemoryLogger } from '../../../logging/logger.ts'
import { formatLogScope } from '../../../logging/logger.ts'
import {
    buildDreamMemoryBatchPrompt,
    buildDreamSystemPrompt,
    buildDreamTurnFeedbackPrompt
} from '../../../prompts/dream.ts'
import { withSourceLabels } from '../../../memory/conversation_sources.ts'
import { formatErrorDetails } from '../../../shared/utils.ts'
import { LivingMemoryToolLoop } from '../../tool_loop.ts'
import type { LivingMemoryLoopTool } from '../../tool_call.ts'
import type { DreamBatch } from '../types.ts'
import { DreamSessionHistory } from './history.ts'
import {
    advanceDreamBatch,
    pendingDreamMemoryIds,
    recordSkippedDreamBatch,
    recordDreamSpeakers,
    type DreamSessionState
} from './state.ts'

/** 每批最多轮次；连续无有效操作达到上限即跳过本批剩余记忆。 */
const maxBatchRounds = 60
const maxIneffectiveRounds = 3

interface DreamSessionRunInput {
    repository: MemoryIdSource
    ctx: Context
    model: string
    /** 模型上下文上限，用于每轮发起前的容量检查。 */
    maxTokenLimit: number
    presetId: string
    assistantLabel: string
    presetPrompt: string
    speakers: readonly PresetSpeakerRecord[]
    state: DreamSessionState
    tools: readonly LivingMemoryLoopTool[]
    logger: LivingMemoryLogger
    signal?: AbortSignal
    loadBatch?: ((batch: DreamBatch) => Promise<
        | { entries: DreamBatch['entries']; speakers: PresetSpeakerRecord[] }
        | undefined
    >) | undefined
}

/**
 * 每批最多 60 轮，由剩余记忆和本轮工具结果决定是否继续。
 */
export async function runDreamSession(input: DreamSessionRunInput) {
    const { ctx, model, maxTokenLimit, state, tools, logger, signal } = input
    signal?.throwIfAborted()
    const systemPrompt = buildDreamSystemPrompt(
        input.assistantLabel,
        input.presetPrompt,
        state.mode
    )
    const history = new DreamSessionHistory(ctx, model, systemPrompt, logger)
    const loop = new LivingMemoryToolLoop({
        ctx,
        model,
        system: systemPrompt,
        tools,
        logger,
        stage: 'dream',
        trace: state.trace?.run,
        history,
        prepareMessages: () => history.prepareMessages(maxTokenLimit, signal),
        onModelCall: fold => history.recordUsage(fold.usage),
        ...(signal === undefined ? {} : { signal })
    })

    while (advanceDreamBatch(state) !== undefined) {
        signal?.throwIfAborted()
        let speakers = input.speakers
        if (input.loadBatch) {
            const refreshed = await input.loadBatch(state.currentBatch!)
            signal?.throwIfAborted()
            if (refreshed === undefined) {
                state.untouchedSeedIds.push(state.currentBatch!.seedMemoryId!)
                state.currentBatch = undefined
                continue
            }
            state.currentBatch = {
                ...state.currentBatch!,
                entries: refreshed.entries
            }
            state.availableMemoryIds = new Set(
                refreshed.entries.map((entry) => entry.id)
            )
            speakers = refreshed.speakers
        }
        const batch = state.currentBatch!
        recordDreamSpeakers(
            state,
            batch.entries.flatMap((entry) => entry.speakerKeys)
        )
        const batchStartedAt = performance.now()
        const entries = await withSourceLabels(ctx, batch.entries)
        signal?.throwIfAborted()
        const modelEntries = await withModelMemoryIds(input.repository, input.presetId, entries)
        signal?.throwIfAborted()
        history.startBatch(buildDreamMemoryBatchPrompt(modelEntries, speakers))
        state.trace?.beginGroup(batch.entries, speakers)
        logger.diagnosticSummary((fields) => ({
            event: 'Dream 批次开始',
            detail: `${formatLogScope(fields)}; 批次：${batch.id}; 总批次：${state.batches.length}; 记忆：${batch.entries.length} 条`
        }))

        let ineffectiveRounds = 0
        for (let round = 1; round <= maxBatchRounds; round++) {
            signal?.throwIfAborted()
            let feedback = '请继续处理当前批次。'
            // 只要工具成功执行，本轮即有效，包括重复操作。
            let effective = false
            try {
                const successfulTools = await loop.runRound(round)
                effective = successfulTools.length > 0
            } catch (error) {
                signal?.throwIfAborted()
                logger.diagnosticSummary((fields) => ({
                    event: 'Dream 本轮处理失败',
                    detail: `${formatLogScope(fields)}; 批次：${batch.id}; 轮次：${round}; 原因：${formatErrorDetails(error)}`
                }))
                feedback = `本轮模型请求或工具执行失败：${formatErrorDetails(error)}`
            }
            signal?.throwIfAborted()

            const pendingAfter = pendingDreamMemoryIds(state)
            ineffectiveRounds = effective ? 0 : ineffectiveRounds + 1
            logger.diagnosticSummary((fields) => ({
                event: 'Dream 本轮处理完成',
                detail: `${formatLogScope(fields)}; 批次：${batch.id}; 轮次：${round}; 已处理：${batch.entries.length - pendingAfter.length}/${batch.entries.length} 条; 连续无有效操作：${ineffectiveRounds} 轮`
            }))
            if (pendingAfter.length === 0) {
                state.trace?.endGroup()
                logger.summary(
                    'Dream 批次完成',
                    `${formatLogScope({ presetId: input.presetId })}; 批次：${batch.id}; 处理记忆：${batch.entries.length} 条; 轮次：${round}; 耗时：${((performance.now() - batchStartedAt) / 1000).toFixed(3)} 秒`
                )
                break
            }
            const pendingRefs = await modelMemoryIds(input.repository, input.presetId, pendingAfter)
            const pendingForModel = pendingAfter.map(pendingRefs.display)
            const skip = ineffectiveRounds >= maxIneffectiveRounds || round === maxBatchRounds
            if (skip) {
                const reason =
                    ineffectiveRounds >= maxIneffectiveRounds
                        ? '连续 3 轮无有效操作'
                        : '达到每批 60 轮上限'
                recordSkippedDreamBatch(state, reason)
                state.trace?.endGroup(`跳过剩余 ${pendingAfter.length} 条（${reason}）`)
                feedback += `\n${reason}，跳过本批剩余记忆并进入下一批。`
                logger.summary(
                    'Dream 跳过批次剩余记忆',
                    `预设：${input.presetId}; 批次：${batch.id}; 原因：${reason}; 已处理：${batch.entries.length - pendingAfter.length}/${batch.entries.length} 条; 跳过：${pendingAfter.length} 条`,
                    'warn'
                )
            }
            history.appendUser(buildDreamTurnFeedbackPrompt(pendingForModel, feedback))
            if (skip) break
        }
    }
}
