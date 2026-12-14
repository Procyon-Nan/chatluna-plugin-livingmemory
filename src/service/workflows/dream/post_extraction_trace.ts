import type { PluginRun } from '@chatluna/conversations'
import type { DreamRunResult } from './types.ts'

type MemoryText = { id: string; content: string }

/** 只保留当前整理组的正文，连续修改同一条记忆时以上次写入结果为准。 */
export class PostExtractionTrace {
    private readonly contents = new Map<string, string>()
    private readonly changes: string[] = []

    constructor(readonly run: PluginRun) {}

    beginGroup(entries: readonly MemoryText[]) {
        this.contents.clear()
        for (const entry of entries) this.contents.set(entry.id, entry.content)
    }

    change(action: string, sources: string[], saved: MemoryText[]) {
        const lines = [action]
        for (const id of sources) lines.push('- ' + this.contents.get(id))
        for (const entry of saved) {
            lines.push('+ ' + entry.content)
            this.contents.set(entry.id, entry.content)
        }
        this.changes.push(lines.join('\n'))
    }

    finish(result: DreamRunResult, count: number) {
        const status = { completed: '整理完成', partial: '部分完成', failed: '整理失败' }
        const lines = [
            `${status[result.status]} · 新记忆 ${count} 条 · 分组 ${result.batchCount} 组 · 未整理 ${result.untouchedSeedIds.length} 条`,
            `检查 ${result.kept} 条 · 合并 ${result.merged} 次 · 拆分 ${result.split} 次 · 更新 ${result.updated} 条 · 归档 ${result.archived} 条（含合并、拆分来源）`
        ]
        for (const batch of result.skippedBatches) lines.push('跳过：' + batch.reason)
        const summary = [lines.join('\n'), ...this.changes].join('\n\n')
        if (result.status === 'completed') {
            void this.run.end({ status: 'ok', summary })
        } else {
            void this.run.end({ status: 'error', summary, error: result.error?.split('\n')[0] ?? `未处理 ${result.unprocessedMemoryIds.length} 条记忆` })
        }
    }
}
