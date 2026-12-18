import type { Context } from 'cordis'
import type {} from '@chatluna/character'
import type { ToolDefinition } from '@chatluna/tool'
import type { LivingMemoryMemoryProviders } from '../../app/memory_providers.ts'
import {
    createCreateMemoryTool,
    createDeleteMemoryTool,
    createGetMessagesTool,
    createMergeMemoriesTool,
    createSplitMemoryTool,
    createUpdateMemoryTool
} from './memory_tools.ts'
import type { ToolRouteResolver } from './tool_runtime.ts'
import { createSearchMemoryTool } from './search_memory_tool.ts'

export interface LivingMemoryToolRegistration {
    enabled: readonly string[]
    createToolMaxMemories: number
    resolveRoute: ToolRouteResolver
}

/**
 * 注册记忆工具。只注册配置里启用的工具，未启用时不影响其它能力。
 * 工具通过 `call.agent` 取得预设与会话，不依赖请求级的中间件状态。
 */
export const registerLivingMemoryTools = (
    ctx: Context,
    providers: LivingMemoryMemoryProviders,
    options: LivingMemoryToolRegistration
) => {
    if (!options.enabled.length) return
    const tools: ToolDefinition<any>[] = [
        createSearchMemoryTool(providers, options.resolveRoute),
        createGetMessagesTool(providers, options.resolveRoute),
        createCreateMemoryTool(providers, options.createToolMaxMemories, options.resolveRoute),
        createUpdateMemoryTool(providers, options.resolveRoute),
        createMergeMemoriesTool(providers, options.resolveRoute),
        createSplitMemoryTool(providers, options.resolveRoute),
        createDeleteMemoryTool(providers, options.resolveRoute)
    ]
    const enabled = tools.filter(tool => options.enabled.includes(tool.name))
    const disposers = enabled.map(tool => ctx.tools.define(tool))
    const names = enabled.map(tool => tool.name)
    const character = ctx.inject(['character'], sub => sub.character.allowTool(names))
    return () => {
        for (const dispose of disposers) dispose()
        return character.dispose()
    }
}
