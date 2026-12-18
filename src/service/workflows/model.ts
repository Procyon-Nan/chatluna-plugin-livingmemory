import { addAbortListener } from 'node:events'
import { ModelError, NoModelError } from '@chatluna/ai'
import type { ChatOptions, ChatResult } from '@chatluna/ai-runtime/ops'
import type { Context } from 'cordis'
import { isModelConfigured, toError } from '../shared/utils.ts'
import type { ModelTrace } from './trace_memory.ts'

export type ModelSkipReason = 'model-not-configured' | 'model-unavailable'

export async function getModelSkipReason(
    ctx: Context,
    model: string,
    signal: AbortSignal
): Promise<ModelSkipReason | null> {
    signal.throwIfAborted()
    if (!isModelConfigured(model)) return 'model-not-configured'
    try {
        await ctx.ai.chat(model).bind({ signal })
        return null
    } catch (error) {
        signal.throwIfAborted()
        if (error instanceof NoModelError) return 'model-unavailable'
        throw error
    }
}

interface ModelRequest extends Pick<ChatOptions, 'messages' | 'system' | 'toolSpecs' | 'toolChoice'> {
    model: string
    signal: AbortSignal
    trace?: ModelTrace | undefined
}

export async function invokeChat(ctx: Context, { signal, trace, ...options }: ModelRequest) {
    signal.throwIfAborted()
    const run = ctx.chatluna.chat({ ...options, ...trace?.dispatch })
    using cancellation = addAbortListener(signal, () => run.abort(toError(signal.reason).message))
    let result: ChatResult
    try {
        result = await run
    } finally {
        // 任务主动取消时保留原始原因，避免被上层当作模型失败重试。
        signal.throwIfAborted()
    }
    const { finish } = result
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new ModelError(finish.failure)
    return result
}
