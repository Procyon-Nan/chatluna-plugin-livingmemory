import type { MemoryEntryRecord } from '../../contracts/memory.ts'

const categories = { identity: '身份', preference: '偏好', fact: '事实', plan: '计划', context: '背景', other: '其他' }
export type TraceSpeakers = ReadonlyMap<string, { speakerLabel: string }>
export type TraceMemory = Pick<MemoryEntryRecord, 'id' | 'type' | 'summary' | 'content' | 'keywords' | 'sentiment' | 'importance' | 'speakerKeys'>

// 轨迹摘要按 Markdown 渲染，出现元素标签时整个摘要会切换成 XML。
export function traceText(text: string) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/[\\*_`[\]~]/g, '\\$&')
        .replace(/^([+-]) /gm, '\\$1 ')
        .replace(/\r?\n/g, '  \n')
}

export function formatTraceChange(label: '画像' | '快照', before: string | undefined, after: string) {
    const current = `**新${label}**  \n${traceText(after || '无')}`
    if (!before) return current
    return `**旧${label}**  \n${traceText(before)}\n\n${current}`
}

export function formatTraceMemory(entry: TraceMemory, speakers: TraceSpeakers) {
    const names = entry.speakerKeys.map(key => speakers.get(key)?.speakerLabel ?? key)
    return [
        '**类别**：' + categories[entry.type],
        '**摘要**：' + traceText(entry.summary ?? '无'),
        '**正文**：' + traceText(entry.content),
        '**关键词**：' + traceText(entry.keywords.join('、') || '无'),
        '**情绪**：' + traceText(entry.sentiment ?? '无'),
        '**重要性**：' + (entry.importance ?? '无'),
        '**关联用户**：' + traceText(names.join('、') || '无')
    ].join('  \n')
}
