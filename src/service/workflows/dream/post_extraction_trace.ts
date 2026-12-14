import type { PluginRun } from '@chatluna/conversations'
import type { DreamRunResult } from './types.ts'

type MemoryText = { id: string; content: string }

/** 分组保留整理前的正文，连续修改时用当前组最近一次写入的内容计算差异。 */
export class PostExtractionTrace {
    private readonly seeds = new Map<string, string>()
    private readonly contents = new Map<string, string>()
    private readonly groups: { seedId: string; input: string; results: string[] }[] = []

    constructor(readonly run: PluginRun) {}

    setSeeds(entries: readonly MemoryText[]) {
        for (const entry of entries) this.seeds.set(entry.id, entry.content)
    }

    beginGroup(entries: readonly MemoryText[]) {
        this.contents.clear()
        for (const entry of entries) this.contents.set(entry.id, entry.content)
        // 分组和刷新都保留原顺序，首条是本次提取的新记忆。
        const [seed, ...related] = entries
        const input = [
            `第 ${this.groups.length + 1} 组 · ${entries.length} 条记忆`,
            '新记忆',
            '- ' + seed.content,
            '关联记忆',
            ...related.map(entry => '- ' + entry.content)
        ].join('\n')
        this.groups.push({ seedId: seed.id, input, results: [] })
    }

    change(action: string, sources: string[], saved: MemoryText[]) {
        const lines = [action]
        for (const id of sources) lines.push('- ' + this.contents.get(id))
        for (const entry of saved) {
            lines.push('+ ' + entry.content)
            this.contents.set(entry.id, entry.content)
        }
        this.groups.at(-1)!.results.push(lines.join('\n'))
    }

    endGroup(skipped?: string) {
        const { results } = this.groups.at(-1)!
        if (skipped) results.push(skipped)
        else if (results.length === 0) results.push('整理结果 · 全部保留')
    }

    finish(result: DreamRunResult, memoryIds: string[]) {
        const status = { completed: '整理完成', partial: '部分完成', failed: '整理失败' }
        const started = new Set(this.groups.map(group => group.seedId))
        const untouched = memoryIds.filter(id => !started.has(id))
        const lines = [
            `${status[result.status]} · 新记忆 ${memoryIds.length} 条 · 分组 ${this.groups.length} 组 · 未整理 ${untouched.length} 条`,
            `检查 ${result.kept} 条 · 合并 ${result.merged} 次 · 拆分 ${result.split} 次 · 更新 ${result.updated} 条 · 归档 ${result.archived} 条（含合并、拆分来源）`
        ]
        const sections = [lines.join('\n')]
        for (const group of this.groups) sections.push(group.input, ...group.results)
        if (untouched.length) {
            sections.push([
                `未参与整理 · ${untouched.length} 条`,
                ...untouched.map(id => '- ' + (this.seeds.get(id) ?? `未读取到正文（${id}）`))
            ].join('\n'))
        }
        const summary = sections.join('\n\n')
        if (result.status === 'completed') {
            void this.run.end({ status: 'ok', summary })
        } else {
            void this.run.end({ status: 'error', summary, error: result.error?.split('\n')[0] ?? `未处理 ${result.unprocessedMemoryIds.length} 条记忆` })
        }
    }
}
