import type {
    AgenticMemorySnapshotItem,
    MemoryEntryRecord,
    MemoryScope
} from '../src/contracts/memory.ts'
import type { Logger } from 'cordis'

export const logger = { info() {}, warn() {}, error() {} } as unknown as Logger

export const scope: MemoryScope = {
    conversationId: 'conversation-1',
    presetId: 'preset-1'
}

export const createMemoryEntry = (id: string): MemoryEntryRecord => {
    const now = new Date('2026-07-01T00:00:00.000Z')
    return {
        id,
        presetId: scope.presetId,
        speakerKeys: [],
        type: 'fact',
        status: 'active',
        content: `content-${id}`,
        keywords: ['keyword'],
        summary: `summary-${id}`,
        sentiment: 'neutral',
        importance: 0.5,
        sourceConversationId: scope.conversationId,
        sourceOrigins: [],
        createdAt: now,
        updatedAt: now
    }
}

export const createSnapshotItem = (
    finalText: string
): AgenticMemorySnapshotItem => {
    return {
        finalText,
        toolCallSummary: {
            searchTexts: ['记忆查询'],
            searchKeywords: [],
            maxCandidates: 3
        },
        matchedMemories: []
    }
}

export const waitFor = async (
    predicate: () => boolean,
    description: string
) => {
    const deadline = Date.now() + 1000
    while (!predicate()) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for ${description}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
}
