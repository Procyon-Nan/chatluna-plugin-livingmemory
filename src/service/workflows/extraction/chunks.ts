import type { ChatHistoryEntry } from '../../chat_history.ts'

/** 从最新消息向前分批，优先保留最近的上下文，再按时间顺序交给提取器。 */
export function planExtractionChunks(
    entries: readonly ChatHistoryEntry[],
    window: number,
    includeOverheard: boolean
): ChatHistoryEntry[][] {
    if (window <= 0) return []
    const limit = window + Math.floor(window / 2)
    const chunks: ChatHistoryEntry[][] = []
    let batch: ChatHistoryEntry[] = []

    // 每次加入一个完整单元。非旁听模式下，超长的连续回复单独成批。
    function add(start: number, end: number) {
        if (batch.length && batch.length + (end - start) > limit) {
            chunks.push(batch.reverse())
            batch = []
        }
        for (let i = end - 1; i >= start; i--) batch.push(entries[i])
    }

    let end = entries.length
    if (!includeOverheard) {
        // 尚未得到回复的尾部消息留到下一次提取。
        while (end > 0 && entries[end - 1].role === 'user') end--
    }
    const latestEnd = end
    let contextStart = 0
    while (end > 0) {
        // 一段由一串用户消息和紧随其后的连续回复组成。
        let replyStart = end
        while (replyStart > 0 && entries[replyStart - 1].role === 'assistant') replyStart--
        let start = replyStart
        while (start > 0 && entries[start - 1].role === 'user') start--

        if (includeOverheard) {
            // 长段从段首按预算切片，倒序加入，最后一片可与更新的段合并。
            const tailSize = (end - start) % limit || limit
            add(end - tailSize, end)
            for (let right = end - tailSize; right > start; right -= limit) {
                add(right - limit, right)
            }
        } else {
            // 保留每次回复及其前一条用户消息，闲聊只保留最新交流之前的一个窗口。
            const exchangeStart = Math.max(start, replyStart - 1)
            if (end === latestEnd) contextStart = exchangeStart - window
            add(Math.max(start, Math.min(contextStart, exchangeStart)), end)
        }
        end = start
    }
    if (batch.length) chunks.push(batch.reverse())
    return chunks.reverse()
}
