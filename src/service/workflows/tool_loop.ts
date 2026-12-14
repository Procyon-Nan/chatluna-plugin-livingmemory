import type { PluginRun } from '@chatluna/conversations'
import { ModelError, type ChatSpecMessage } from '@chatluna/ai'
import type { ChatResult } from '@chatluna/ai-runtime/ops'
import type { Context } from 'cordis'
import type { ChatToolCallBlock, JsonSchemaNode } from '@chatluna/message'
import { schemasteryToJsonSchemaNode } from '@chatluna/schema'
import { formatErrorDetails, toError } from '../shared/utils.ts'
import { formatLogScope, type LivingMemoryLogger } from '../logging/logger.ts'
import { ModelCallLogs, modelStageLabels } from '../logging/model_calls.ts'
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
    logger: LivingMemoryLogger
} & (
    | { stage: 'recall'; input: string; trace: PluginRun; signal: AbortSignal }
    | {
        stage: 'dream'
        trace: PluginRun | undefined
        history: LivingMemoryChatHistory
        signal?: AbortSignal
        prepareMessages(): Promise<readonly ChatSpecMessage[]>
        onModelCall(result: ChatResult): void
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
    private readonly log: ModelCallLogs
    private readonly specs: { name: string; description: string; parameters: JsonSchemaNode }[]
    private readonly toolsByName: Map<string, LivingMemoryLoopTool>

    constructor(private readonly options: LivingMemoryToolLoopOptions) {
        this.log = new ModelCallLogs(options.logger, options.stage)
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
    }): Promise<number> {
        const { maxModelCalls, conclusiveTools } = options
        for (let step = 1; step <= maxModelCalls; step++) {
            const successfulTools = await this.runRound(step)
            if (successfulTools.some((name) => conclusiveTools.includes(name))) {
                return step
            }
        }
        throw new Error(
            `${modelStageLabels[this.options.stage]}在 ${maxModelCalls} 次模型调用内未完成`
        )
    }

    /** 执行一次模型调用，返回本轮成功执行的工具名；协议纠正也占一轮。 */
    async runRound(step: number): Promise<string[]> {
        const { signal } = this.options
        signal?.throwIfAborted()
        const messages = this.options.stage === 'dream' ? await this.options.prepareMessages() : this.history.messages
        const fold = await this.callModel(messages, step)
        signal?.throwIfAborted()
        if (this.options.stage === 'dream') this.options.onModelCall(fold)

        if (fold.toolCalls.length === 0) {
            this.history.messages.push({
                role: 'user',
                content: textBlocks(missingToolCallMessage)
            })
            return []
        }
        if (this.options.stage === 'recall' && fold.toolCalls.length > 1) {
            const { trace } = this.options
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
            this.options.logger.diagnosticSummary(fields => ({
                event: `${modelStageLabels[this.options.stage]}工具结果`,
                detail: `${formatLogScope(fields)}; 调用序号：${step}; 工具：${call.toolName}`,
                blocks: [{ title: outcome.ok ? '执行成功' : '执行失败', value: outcome.text }]
            }))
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
        const { trace } = this.options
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

    private async callModel(
        messages: readonly ChatSpecMessage[],
        step: number
    ): Promise<ChatResult> {
        const { ctx, model, logger } = this.options
        try {
            const fold = await ctx.chatluna.chat({
                model,
                system: this.options.system,
                messages: [...messages],
                toolSpecs: this.specs,
                toolChoice: 'required',
                beforeDispatch: this.log.beforeDispatch(step)
            })
            if (fold.finish.kind === 'error' || fold.finish.kind === 'aborted') throw new ModelError(fold.finish.failure)
            this.log.response(step, fold)
            return fold
        } catch (error) {
            this.options.signal?.throwIfAborted()
            logger.diagnosticSummary((fields) => ({
                event: `${modelStageLabels[this.options.stage]}模型调用失败`,
                detail: `${formatLogScope(fields)}; 模型：${model}; 调用序号：${step}; 原因：${formatErrorDetails(error)}`
            }))
            throw error
        }
    }
}
