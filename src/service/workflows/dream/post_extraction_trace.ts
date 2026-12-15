import type { PluginRun } from '@chatluna/conversations'
import type { DreamRunResult } from './types.ts'
import type { DreamMemoryEntryRecord } from '../../../contracts/workflows.ts'
import type { PresetSpeakerRecord } from '../../../contracts/memory.ts'
import { ModelTrace, formatTraceMemory, type TraceMemory, type TraceSpeakers } from '../trace_memory.ts'

/** 复用组内已排版的条目，连续修改时以上一次写入结果为准。 */
export class PostExtractionTrace extends ModelTrace {
    private readonly seeds = new Map<string, DreamMemoryEntryRecord>()
    private readonly formatted = new Map<string, string>()
    private readonly groups: { seedId: string; input: string; results: string[] }[] = []

    constructor(run: PluginRun, private speakers: TraceSpeakers = new Map()) {
        super(run)
    }

    setSeeds(entries: readonly DreamMemoryEntryRecord[]) {
        for (const entry of entries) this.seeds.set(entry.id, entry)
    }

    beginGroup(entries: readonly DreamMemoryEntryRecord[], speakers: readonly PresetSpeakerRecord[]) {
        this.speakers = new Map(speakers.map(speaker => [speaker.speakerKey, speaker]))
        this.formatted.clear()
        // 分组和刷新都保留原顺序，首条是本次提取的新记忆。
        const [seed, ...related] = entries
        const input = [
            `**第 ${this.groups.length + 1} 组 · ${entries.length} 条记忆**`,
            '**新记忆**',
            this.format(seed),
            `**关联记忆 · ${related.length} 条**`,
            ...related.map(entry => this.format(entry))
        ].join('\n\n')
        this.groups.push({ seedId: seed.id, input, results: [] })
    }

    private format(entry: TraceMemory) {
        const text = formatTraceMemory(entry, this.speakers)
        this.formatted.set(entry.id, text)
        return text
    }

    change(action: '合并' | '拆分' | '更新' | '归档', sources: string[], saved: TraceMemory[]) {
        const results = this.groups.at(-1)!.results
        const before = sources.map(id => this.formatted.get(id)!)
        results.push(`**${action}记忆**`)
        if (action === '归档') {
            results.push(...before)
            return
        }
        results.push(
            `**${action}前 · ${sources.length} 条**`, ...before,
            `**${action}后 · ${saved.length} 条**`, ...saved.map(entry => this.format(entry))
        )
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
        const sections = [lines.join('  \n')]
        for (const group of this.groups) sections.push(group.input, ...group.results)
        if (untouched.length) {
            sections.push(`**未参与整理 · ${untouched.length} 条**`)
            for (const id of untouched) {
                const entry = this.seeds.get(id)
                sections.push(entry ? formatTraceMemory(entry, this.speakers) : `未读取到正文（${id}）`)
            }
        }
        const summary = sections.join('\n\n')
        if (result.status === 'completed') {
            void this.end({ status: 'ok', summary })
        } else {
            void this.end({ status: 'error', summary, error: result.error?.split('\n')[0] ?? `未处理 ${result.unprocessedMemoryIds.length} 条记忆` })
        }
    }
}
