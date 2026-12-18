import type { Context } from 'cordis'
import { getModelSkipReason, type ModelSkipReason } from '../model.ts'
import type { AttributedMemoryItem } from '../../../contracts/workflows.ts'
import { MemoryInputError } from '../../memory/errors.ts'
import { extractionResultTool } from '../../prompts/memory_tools.ts'
import { buildExtractionPrompts } from '../../prompts/extraction.ts'
import { normalizeMemoryKeywords } from '../../memory/entry_fields.ts'
import type { ModelTrace } from '../trace_memory.ts'
import { invokeStructuredOutput } from '../structured_output.ts'
import { resolveScopeAssistantLabel } from '../../memory/helpers.ts'
import { resolveSpeakerKeysByLabels } from '../../memory/speaker_identity.ts'

export interface LivingMemoryExtractionResult {
    extracted: AttributedMemoryItem[]
    skippedReason: ModelSkipReason | null
    // 结果工具调用或参数无法通过 Schema 校验时的原因。为 null 表示成功，
    // 包括模型通过工具提交空 memories 数组并说明原因。
    parseError: string | null
}

export interface LivingMemoryExtractionContext {
    trace: ModelTrace
    presetId: string
    presetLabel?: string | undefined
    presetPrompt: string
    speakers: Array<{
        speakerLabel: string
        speakerKey: string
    }>
}

export class LivingMemoryExtractor {
    constructor(
        private readonly ctx: Context,
        private readonly mainModel: string
    ) {}

    async extract(
        input: string,
        context: LivingMemoryExtractionContext,
        signal: AbortSignal
    ): Promise<LivingMemoryExtractionResult> {
        const skippedReason = await getModelSkipReason(this.ctx, this.mainModel, signal)
        if (skippedReason) return { extracted: [], skippedReason, parseError: null }

        const result = await invokeStructuredOutput({
            ctx: this.ctx,
            model: this.mainModel,
            trace: context.trace,
            tool: extractionResultTool,
            ...buildExtractionPrompts({
                chatHistory: input,
                speakerLabels: context.speakers.map(speaker => speaker.speakerLabel),
                assistantLabel: resolveScopeAssistantLabel(context),
                presetPrompt: context.presetPrompt
            }),
            signal,
            validateResult: ({ memories }) => {
                try {
                    for (const memory of memories) {
                        resolveSpeakerKeysByLabels(
                            memory.speakerLabels,
                            context.speakers
                        )
                    }
                } catch (error) {
                    if (!(error instanceof MemoryInputError)) throw error
                    return error.message
                }
            },
            stringifiedArrayField: 'memories'
        })
        const extracted =
            result.value?.memories.map((item): AttributedMemoryItem => {
                return {
                    type: item.type,
                    content: item.content,
                    summary: item.summary,
                    keywords: normalizeMemoryKeywords(item.keywords),
                    sentiment: item.sentiment,
                    importance: item.importance,
                    speakerKeys: resolveSpeakerKeysByLabels(
                        item.speakerLabels,
                        context.speakers
                    )
                }
            }) ?? []

        return {
            extracted,
            skippedReason: null,
            parseError: result.parseError
        }
    }
}
