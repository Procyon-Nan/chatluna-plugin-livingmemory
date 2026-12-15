import type { PluginRun } from '@chatluna/conversations'
import type { UserProfileGroup, UserProfileOutcome } from '../user_profile.ts'
import { formatTraceChange, formatTraceMemory, traceText, type TraceSpeakers } from './trace_memory.ts'

const labels = { created: '生成画像', updated: '更新画像', kept: '模型保留原画像', deferred: '模型暂不生成', skipped: '系统跳过', failed: '失败' }

export class UserProfileTrace {
    private readonly sections: string[] = []
    private readonly counts = { created: 0, updated: 0, kept: 0, deferred: 0, skipped: 0, failed: 0 }

    constructor(private readonly run: PluginRun) {}

    skip(label: string, count: number, reason: string) {
        this.counts.skipped++
        this.sections.push(`**${traceText(label)} · 系统跳过**  \n本次新增或变动 ${count} 条 · ${reason}，未调用模型`)
    }

    result(group: UserProfileGroup, outcome: UserProfileOutcome, speakers: TraceSpeakers) {
        const change = group.existingProfile ? 'updated' : 'created'
        const action = outcome.action === 'generated' ? change : outcome.action
        this.counts[action]++
        const lines = [
            `**${traceText(group.speakerLabel)} · ${labels[action]}**  \n本次新增或变动 ${group.entries.length} 条`,
            '**原因**：' + traceText(outcome.reason),
            ...group.entries.map(entry => formatTraceMemory(entry, speakers))
        ]
        if (outcome.action === 'generated') {
            lines.push(formatTraceChange('画像', group.existingProfile?.content, outcome.content))
        }
        this.sections.push(lines.join('\n\n'))
    }

    finish(error?: string, cancelled = false) {
        const stats = (Object.keys(labels) as (keyof typeof labels)[])
            .filter(key => this.counts[key])
            .map(key => `${labels[key]} ${this.counts[key]} 人`)
        const header = [`已处理 ${this.sections.length} 人`, ...stats].join(' · ')
        const summary = this.sections.length || error !== undefined || cancelled
            ? [header, ...this.sections].join('\n\n')
            : '本次变动中没有关联用户的活跃记忆'
        if (cancelled) return this.run.end({ status: 'skipped', summary: '画像任务已取消\n' + summary })
        const { failed, skipped } = this.counts
        if (error !== undefined || failed) {
            return this.run.end({ status: 'error', summary, error: error ?? `${failed} 人画像处理失败` })
        }
        return this.run.end({ status: skipped === this.sections.length ? 'skipped' : 'ok', summary })
    }
}
