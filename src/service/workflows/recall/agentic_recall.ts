import type { ModelTrace } from '../trace_memory.ts'
import type { RouteSettings } from '../../../routing.ts'
import type { Context } from 'cordis'
import type { MemoryScope } from '../../../contracts/memory.ts'
import { MemoryInputError } from '../../memory/errors.ts'
import { resolveScopeAssistantLabel } from '../../memory/helpers.ts'
import { renderMemoriesForModel } from '../../prompts/memory_entries.ts'
import {
    memoryPassTool,
    memorySearchTool,
    memoryUpdateSnapshotTool,
    snapshotMaxLineLength
} from '../../prompts/memory_tools.ts'
import { buildSnapshotRecallPrompts } from '../../prompts/agentic_recall.ts'
import type { LivingMemoryLoopTool } from '../tool_call.ts'
import { LivingMemoryToolLoop } from '../tool_loop.ts'
import type { LivingMemorySearchEngine } from './memory_search_engine.ts'

type RecallRule = Pick<RouteSettings, 'snapshotMaxLines' | 'enableConversationIsolation'>

interface SearchArgs {
    searchTexts: string[]
    searchKeywords?: string[]
}

type SnapshotOperation =
    | { type: 'append'; text: string }
    | { type: 'replace'; line: number; text: string }
    | { type: 'delete'; line: number }

const agenticRecallMaxModelCalls = 6
const noMemoryFoundMessage = '没有找到相关记忆。'

/**
 * 快照编辑的行号指向同一份基线，删除不改变其余
 * 原行编号，追加按提交顺序接在末尾。全部校验通过后才返回最终文本。
 */
const applySnapshotOperations = (
    operations: readonly SnapshotOperation[],
    lines: readonly string[],
    maxLines: number
): string => {
    const changes = new Map<number, string | null>()
    const additions: string[] = []

    for (const operation of operations) {
        if (operation.type === 'append') {
            additions.push(operation.text)
            continue
        }
        const { line } = operation
        if (line >= lines.length) {
            throw new MemoryInputError(`行号 ${line} 超出旧快照的 ${lines.length} 行范围。`)
        }
        if (changes.has(line)) {
            throw new MemoryInputError(`第 ${line} 行存在重复操作，请为该行提交一个操作。`)
        }
        changes.set(line, operation.type === 'delete' ? null : operation.text)
    }

    const updatedLines = lines.flatMap((text, index) => {
        const change = changes.get(index)
        return change === null ? [] : [change ?? text]
    })
    const finalLines = [...updatedLines, ...additions]
    if (finalLines.length > maxLines) {
        throw new MemoryInputError(
            `编辑后的快照共 ${finalLines.length} 行，上限为 ${maxLines} 行，请删减后重新提交。`
        )
    }
    // 新提交的文本已由工具 schema 校验，这里只检查原样保留的旧行。
    const oversizedLines = lines.flatMap((text, index) =>
        !changes.has(index) && text.length > snapshotMaxLineLength ? [index] : []
    )
    if (oversizedLines.length > 0) {
        throw new MemoryInputError(
            `旧快照行号 ${oversizedLines.join('、')} 的内容超过 ${snapshotMaxLineLength} 个字符，请缩短或删除这些行后重新提交。`
        )
    }
    return finalLines.join('\n').trim()
}

const createRecallTools = (options: {
    searchEngine: Pick<LivingMemorySearchEngine, 'searchMemories'>
    rules: RecallRule
    scope: MemoryScope
    signal: AbortSignal
    snapshotLines: readonly string[]
    saveSnapshot: (content: string) => Promise<void>
}): LivingMemoryLoopTool[] => {
    const { searchEngine, rules, scope, snapshotLines } = options

    return [
        {
            name: memorySearchTool.name,
            description: memorySearchTool.description,
            args: memorySearchTool.schema,
            async run(input: SearchArgs) {
                const conversationId = rules.enableConversationIsolation
                    ? scope.conversationId
                    : undefined
                const results = await searchEngine.searchMemories(
                    scope.presetId,
                    { ...input, memoryTypes: ['all'], memoryStatus: 'active', signal: options.signal },
                    conversationId
                )
                return results.length === 0
                    ? noMemoryFoundMessage
                    : renderMemoriesForModel(results)
            }
        },
        {
            name: memoryUpdateSnapshotTool.name,
            description: [
                memoryUpdateSnapshotTool.description,
                `编辑后的快照最多 ${rules.snapshotMaxLines} 行，每行最多 ${snapshotMaxLineLength} 个字符。`
            ].join('\n'),
            args: memoryUpdateSnapshotTool.schema,
            async run(input: { operations: SnapshotOperation[] }) {
                const finalText = applySnapshotOperations(
                    input.operations,
                    snapshotLines,
                    rules.snapshotMaxLines
                )
                await options.saveSnapshot(finalText)
                return { updated: true }
            }
        },
        {
            name: memoryPassTool.name,
            description: memoryPassTool.description,
            args: memoryPassTool.schema,
            run: async () => ({ updated: false })
        }
    ]
}

export class LivingMemoryAgenticRecallExecutor {
    constructor(
        private readonly ctx: Context,
        private readonly subModel: string,
        private readonly searchEngine: LivingMemorySearchEngine
    ) {}

    async run(
        rules: RecallRule,
        scope: MemoryScope,
        chatHistory: string,
        snapshotLines: readonly string[],
        saveSnapshot: (content: string) => Promise<void>,
        signal: AbortSignal,
        trace: ModelTrace
    ): Promise<void> {
        signal.throwIfAborted()
        const prompt = buildSnapshotRecallPrompts({
            assistantLabel: resolveScopeAssistantLabel(scope),
            chatHistory,
            snapshotLines,
            snapshotMaxLines: rules.snapshotMaxLines
        })
        const loop = new LivingMemoryToolLoop({
            ctx: this.ctx,
            model: this.subModel,
            system: prompt.systemPrompt,
            input: prompt.inputPrompt,
            tools: createRecallTools({
                searchEngine: this.searchEngine,
                rules,
                scope,
                signal,
                snapshotLines,
                saveSnapshot
            }),
            stage: 'recall',
            trace,
            signal
        })
        await loop.runUntilConclusion({
            maxModelCalls: agenticRecallMaxModelCalls,
            conclusiveTools: [memoryPassTool.name, memoryUpdateSnapshotTool.name]
        })
    }
}
