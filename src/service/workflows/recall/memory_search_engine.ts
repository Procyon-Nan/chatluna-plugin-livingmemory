import type { Context } from 'cordis'
import type {} from '@chatluna/ai-runtime/ops'
import type {
    LivingMemorySearchDetailedResult,
    LivingMemorySearchInput,
    LivingMemorySearchResult,
    MemoryEntryType
} from '../../../contracts/memory.ts'
import type { MemoryVectorSearch } from '../../../contracts/vector_index.ts'
import type {
    LivingMemoryConfig,
    LivingMemorySearchProvider,
    RecallRepository
} from '../../../contracts/workflows.ts'
import { isModelConfigured } from '../../shared/utils.ts'
import { loadIndexedMemoryEntries } from './indexed_entries.ts'

type MemorySearchConfig = Pick<
    LivingMemoryConfig,
    'memorySearchToolMaxResults' | 'memorySearchMinSimilarity' | 'rerankModel'
>

/** 配置了 Reranker 时，混合检索候选量按结果上限扩大该倍数后再重排。 */
const RERANK_CANDIDATE_MULTIPLIER = 3

const resolveMemoryTypes = (
    input: LivingMemorySearchInput
): MemoryEntryType[] | null => {
    if (input.memoryTypes.includes('all')) {
        return null
    }
    return input.memoryTypes as MemoryEntryType[]
}

export class LivingMemorySearchEngine implements LivingMemorySearchProvider {
    constructor(
        private readonly ctx: Context,
        private readonly config: MemorySearchConfig,
        private readonly repository: RecallRepository,
        private readonly vectorSearch: MemoryVectorSearch
    ) {}

    async searchMemories(
        presetId: string,
        input: LivingMemorySearchInput,
        conversationId?: string
    ): Promise<LivingMemorySearchResult[]> {
        const detailed = await this.searchMemoriesDetailed(
            presetId,
            input,
            conversationId
        )
        return detailed.map((entry) => ({
            id: entry.id,
            type: entry.type,
            content: entry.content,
            keywords: [...entry.keywords],
            summary: entry.summary,
            sentiment: entry.sentiment,
            importance: entry.importance,
            sourceLabel: entry.sourceLabel,
            speakerLabels: entry.speakerLabels,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt
        }))
    }

    async searchMemoriesDetailed(
        presetId: string,
        input: LivingMemorySearchInput,
        conversationId?: string,
        excludedMemoryIds?: string[]
    ): Promise<LivingMemorySearchDetailedResult[]> {
        const { signal } = input
        const limit = this.config.memorySearchToolMaxResults
        const hasReranker = isModelConfigured(this.config.rerankModel)
        const hits = await this.vectorSearch.searchHybrid({
            signal,
            presetId,
            conversationId,
            excludedMemoryIds,
            searchTexts: input.searchTexts,
            keywords: input.searchKeywords ?? [],
            memoryTypes: resolveMemoryTypes(input),
            memoryStatus: input.memoryStatus ?? 'active',
            maxCandidates: hasReranker
                ? limit * RERANK_CANDIDATE_MULTIPLIER
                : limit,
            minSimilarity: this.config.memorySearchMinSimilarity
        })
        signal?.throwIfAborted()
        const entries = await loadIndexedMemoryEntries(
            this.repository,
            presetId,
            hits.map((hit) => hit.memoryId)
        )
        signal?.throwIfAborted()
        const results = entries.map((entry, index) => {
            const hit = hits[index]
            return {
                id: entry.id,
                type: entry.type,
                content: entry.content,
                keywords: [...entry.keywords],
                summary: entry.summary,
                sentiment: entry.sentiment,
                importance: entry.importance,
                sourceLabel: entry.sourceLabel,
                speakerLabels: entry.speakerLabels,
                createdAt: entry.createdAt,
                updatedAt: entry.updatedAt,
                cosineScore: hit.cosineScore,
                keywordMatchCount: hit.keywordMatchCount,
                boostedScore: hit.boostedScore,
                rerankScore: null
            }
        })
        if (!hasReranker || results.length === 0) {
            return results
        }

        try {
            return await this.rerank(input.searchTexts, results, limit, signal)
        } catch (error) {
            signal?.throwIfAborted()
            this.ctx.logger.warn(`记忆重排序降级，预设 ${presetId}，模型 ${this.config.rerankModel}，沿用混合检索排序 %o`, error)
            return results.slice(0, limit)
        }
    }

    /**
     * 每条查询短语各自重排一次，候选取各次得分的最大值，与混合检索多向量
     * 取最大的合并口径一致；未被任何一次重排返回的候选不进入结果。
     */
    private async rerank(
        searchTexts: string[],
        candidates: LivingMemorySearchDetailedResult[],
        limit: number,
        signal?: AbortSignal
    ): Promise<LivingMemorySearchDetailedResult[]> {
        const documents = candidates.map((candidate) => candidate.content)
        // 每个候选取各查询短语的最高分；rerank 的分数与候选顺序一致。
        const rankings = await Promise.all(
            searchTexts.map((searchText) =>
                this.ctx.chatluna.rerank(searchText, documents, {
                    model: this.config.rerankModel,
                    topN: documents.length,
                    ...(signal && { signal })
                })
            )
        )
        signal?.throwIfAborted()
        const bestScores = new Map<number, number>()
        for (const ranking of rankings) {
            if (ranking.scores.length !== candidates.length) {
                throw new Error(
                    `memory rerank score count mismatch: ` +
                        `expected=${candidates.length}, actual=${ranking.scores.length}`
                )
            }
            for (const [index, relevanceScore] of ranking.scores.entries()) {
                bestScores.set(
                    index,
                    Math.max(bestScores.get(index) ?? -Infinity, relevanceScore)
                )
            }
        }

        return [...bestScores]
            .sort(
                ([leftIndex, leftScore], [rightIndex, rightScore]) =>
                    rightScore - leftScore || leftIndex - rightIndex
            )
            .slice(0, limit)
            .map(([index, rerankScore]) => ({
                ...candidates[index],
                rerankScore
            }))
    }
}
