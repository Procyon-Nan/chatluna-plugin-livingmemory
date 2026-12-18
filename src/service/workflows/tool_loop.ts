import type { ModelTrace } from './trace_memory.ts'
import { ModelError, type ChatSpecMessage, type ToolSpec } from '@chatluna/ai'
import type { ChatResult } from '@chatluna/ai-runtime/ops'
import type { Context } from 'cordis'
import type { ChatToolCallBlock, JsonSchemaNode } from '@chatluna/message'
import { schemasteryToJsonSchemaNode } from '@chatluna/schema'
import { toError } from '../shared/utils.ts'
import type { DreamSessionHistory } from './dream/session/history.ts'
import {
    runLivingMemoryToolCall,
    textBlocks,
    type LivingMemoryChatHistory,
    type LivingMemoryLoopTool
} from './tool_call.ts'

export type LivingMemoryToolLoopOptions = {
    ctx: Context
    model: string
    system: string
    tools: readonly LivingMemoryLoopTool[]
} & (
    | { stage: 'recall'; input: string; trace: ModelTrace; signal: AbortSignal }
    | {
        stage: 'dream'
        trace: ModelTrace | undefined
        history: DreamSessionHistory
        maxTokenLimit: number
        signal?: AbortSignal
    }
)

const missingToolCallMessage =
    '你必须调用任务限定的工具提交结果。不要输出普通文本、Markdown 或解释说明。'

const multipleToolCallsMessage =
    '每次只调用一个工具，根据工具返回结果决定下一步操作，请重新提交。'

/** 维护内部工作流的模型和工具历史，由调用方决定按单轮推进还是等待收尾工具。 */
export class LivingMemoryToolLoop {
    private callNumber = 0
    private readonly history: LivingMemoryChatHistory
    private readonly specs: ToolSpec[]
    private readonly toolsByName: Map<string, LivingMemoryLoopTool>

    constructor(private readonly options: LivingMemoryToolLoopOptions) {
        this.history = options.stage === 'dream' ? options.history : {
            messages: [{ role: 'user', content: textBlocks(options.input) }]
        }
        this.specs = options.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: schemasteryToJsonSchemaNode(tool.args) as JsonSchemaNode
        }))
        this.toolsByName = new Map(
            options.tools.map((tool) => [tool.name, tool])
        )
    }

    async runUntilConclusion(options: {
        maxModelCalls: number
        conclusiveTools: readonly string[]
    }): Promise<void> {
        const { maxModelCalls, conclusiveTools } = options
        for (let step = 1; step <= maxModelCalls; step++) {
            const successfulTools = await this.runRound(step)
            if (successfulTools.some((name) => conclusiveTools.includes(name))) {
                return
            }
        }
        throw new Error(
            `${this.options.stage === 'recall' ? '召回' : 'Dream'}在 ${maxModelCalls} 次模型调用内未完成`
        )
    }

    /** 执行一次模型调用，返回本轮成功执行的工具名；协议纠正也占一轮。 */
    async runRound(step: number): Promise<string[]> {
        const { options } = this
        const { signal } = options
        signal?.throwIfAborted()
        const messages = options.stage === 'dream'
            ? await options.history.prepareMessages(options.maxTokenLimit, this.specs, signal)
            : this.history.messages
        const fold = await this.callModel(messages)
        signal?.throwIfAborted()
        if (options.stage === 'dream') options.history.recordUsage(fold.usage)

        if (fold.toolCalls.length === 0) {
            this.history.messages.push({
                role: 'user',
                content: textBlocks(missingToolCallMessage)
            })
            return []
        }
        if (options.stage === 'recall' && fold.toolCalls.length > 1) {
            const trace = options.trace.run
            for (const [index, call] of fold.toolCalls.entries()) {
                const id = `${step}:${index}`
                void trace.call({ id, name: call.toolName, input: call.input })
                void trace.result(id, { error: multipleToolCallsMessage })
            }
            this.history.messages.push({
                role: 'user',
                content: textBlocks(multipleToolCallsMessage)
            })
            return []
        }

        this.history.messages.push({
            role: 'assistant',
            content: fold.content
        })
        const successfulTools: string[] = []
        for (const call of fold.toolCalls) {
            signal?.throwIfAborted()
            const outcome = await this.runTool(call)
            signal?.throwIfAborted()
            if (outcome.ok) successfulTools.push(call.toolName)
            this.history.messages.push({
                role: 'tool',
                content: [
                    {
                        type: 'tool-result',
                        toolCallId: call.toolCallId,
                        toolName: call.toolName,
                        output: { type: 'text', value: outcome.text }
                    }
                ]
            })
        }
        return successfulTools
    }

    private async runTool(call: ChatToolCallBlock) {
        const tool = this.toolsByName.get(call.toolName)
        const trace = this.options.trace?.run
        if (!trace) return runLivingMemoryToolCall(tool, call)
        const id = String(++this.callNumber)
        void trace.call({ id, name: call.toolName, input: call.input })
        try {
            const outcome = await runLivingMemoryToolCall(tool, call)
            void trace.result(id, outcome.ok ? { output: outcome.text } : { error: outcome.text })
            return outcome
        } catch (error) {
            void trace.result(id, { error: toError(error).message })
            throw error
        }
    }

    private async callModel(messages: readonly ChatSpecMessage[]): Promise<ChatResult> {
        const { ctx, model, system } = this.options
        const fold = await ctx.chatluna.chat({
            model,
            ...this.options.trace?.dispatch,
            system,
            messages: [...messages],
            toolSpecs: this.specs,
            toolChoice: 'required'
        })
        if (fold.finish.kind === 'error' || fold.finish.kind === 'aborted') throw new ModelError(fold.finish.failure)
        return fold
    }
}
