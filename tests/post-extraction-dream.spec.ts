import { PostExtractionTrace } from '../src/service/workflows/dream/post_extraction_trace.ts'
import assert from 'node:assert/strict'
import {
    buildPostExtractionDreamBatches,
    refreshPostExtractionDreamBatch
} from '../src/service/workflows/dream/post_extraction.ts'
import {
    advanceDreamBatch,
    createDreamSessionState,
    getDreamCoverage,
    recordDreamOperation
} from '../src/service/workflows/dream/session/state.ts'
import { LivingMemoryDreamCoordinator } from '../src/service/workflows/dream/coordinator.ts'
import {
    createDreamRunResult,
    createMemoryEntry,
    logger,
    scope,
    waitFor
} from './workflow-test-utils.ts'

it('excludes the whole extraction and skips a seed with no neighbors', async () => {
    const entries = ['x', 'y', 'a'].map((id) => createMemoryEntry(id))
    const plan = await buildPostExtractionDreamBatches(
        scope.presetId,
        ['x', 'y'],
        entries.slice(0, 2),
        {
            getEntriesByPresetAndIds: async (_preset, ids) =>
                entries.filter((entry) => ids.includes(entry.id))
        },
        {
            searchMemoriesDetailed: async (
                _preset,
                input,
                conversationId,
                excluded
            ) => {
                assert.deepEqual(excluded, ['x', 'y'])
                assert.equal(conversationId, undefined)
                assert.deepEqual(input.searchKeywords, [])
                return input.searchTexts[0] === 'content-x'
                    ? [
                          {
                              ...entries[2],
                              cosineScore: 0.9,
                              keywordMatchCount: 0,
                              boostedScore: 0.9,
                              rerankScore: null
                          }
                      ]
                    : []
            }
        }
    )
    assert.deepEqual(
        plan.batches.map((batch) => batch.entries.map((entry) => entry.id)),
        [['x', 'a']]
    )
    assert.deepEqual(plan.untouchedSeedIds, ['y'])
})

it('refreshes original members and drops archived sources without substituting replacements', async () => {
    const batch = {
        id: 'y',
        seedMemoryId: 'y',
        entries: ['y', 'a', 'b'].map((id) => createMemoryEntry(id))
    }
    const records = [
        createMemoryEntry('y'),
        { ...createMemoryEntry('a'), content: 'new content' },
        createMemoryEntry('b', 'archived'),
        createMemoryEntry('replacement')
    ]
    const repository = {
        getEntriesByPresetAndIds: async (_preset: string, ids: string[]) =>
            records.filter((entry) => ids.includes(entry.id)),
        listPresetSpeakers: async () => []
    }
    const loaded = await refreshPostExtractionDreamBatch(
        scope.presetId,
        batch,
        repository
    )
    assert.deepEqual(
        loaded!.entries.map((entry) => entry.id),
        ['y', 'a']
    )
    assert.equal(loaded!.entries[1].content, 'new content')
    records[1].status = 'archived'
    assert.equal(
        await refreshPostExtractionDreamBatch(
            scope.presetId,
            batch,
            repository
        ),
        undefined
    )
})

it('resets group permissions and keeps an earlier group omission after later success', () => {
    const state = createDreamSessionState(['x', 'y'], 'post-extraction')
    state.batches = [
        ['x', 'a'],
        ['y', 'a']
    ].map((ids) => ({
        id: ids[0],
        seedMemoryId: ids[0],
        entries: ids.map((id) => createMemoryEntry(id))
    }))
    advanceDreamBatch(state)
    recordDreamOperation(state, ['x'], 'kept')
    state.availableMemoryIds.add('replacement')
    advanceDreamBatch(state)
    assert.deepEqual([...state.availableMemoryIds], ['y', 'a'])
    assert.equal(state.processedMemoryIds.has('a'), false)
    recordDreamOperation(state, ['y', 'a'], 'kept')
    advanceDreamBatch(state)
    assert.deepEqual(getDreamCoverage(state), {
        targetCount: 4,
        processedCount: 3,
        unprocessedMemoryIds: ['a']
    })
})

it('shows changes in order, including edits to an earlier merge result', () => {
    let summary = ''
    const trace = new PostExtractionTrace({
        async call() {}, async result() {},
        async end(event) { summary = event.summary! }
    })
    trace.setSeeds(['a', 'd', 'e'].map(id => createMemoryEntry(id)))
    trace.beginGroup([createMemoryEntry('a'), createMemoryEntry('b')])
    trace.change('合并记忆', ['a', 'b'], [{ id: 'c', content: '合并结果' }])
    trace.change('更新记忆', ['c'], [{ id: 'c', content: '更新结果' }])
    trace.endGroup()
    trace.beginGroup([createMemoryEntry('d'), createMemoryEntry('f')])
    trace.endGroup()
    trace.finish({ ...createDreamRunResult(), merged: 1, updated: 1, untouchedSeedIds: ['e'] }, ['a', 'd', 'e'])
    assert.ok(summary.includes('新记忆 3 条 · 分组 2 组 · 未整理 1 条'))
    assert.ok(summary.includes('第 1 组 · 2 条记忆\n新记忆\n- content-a\n关联记忆\n- content-b\n\n合并记忆'))
    assert.ok(summary.includes('合并记忆\n- content-a\n- content-b\n+ 合并结果\n\n更新记忆\n- 合并结果\n+ 更新结果'))
    assert.ok(summary.endsWith('第 2 组 · 2 条记忆\n新记忆\n- content-d\n关联记忆\n- content-f\n\n整理结果 · 全部保留\n\n未参与整理 · 1 条\n- content-e'))
})

it('lists seeds that never started when planning fails', () => {
    let summary = ''
    const trace = new PostExtractionTrace({
        async call() {}, async result() {},
        async end(event) { summary = event.summary! }
    })
    trace.setSeeds([createMemoryEntry('a')])
    trace.finish({ ...createDreamRunResult(), status: 'failed', error: 'search failed' }, ['a'])
    assert.ok(summary.endsWith('未参与整理 · 1 条\n- content-a'))
})

it('runs post-extraction Dream tasks in FIFO order', async () => {
    const ended: string[] = []
    const record = ({ title }: { title: string }) => ({
        async call() {}, async result() {}, async end() { ended.push(title) }
    })
    const started: string[][] = []
    let release!: () => void
    const first = new Promise<void>((resolve) => {
        release = resolve
    })
    const coordinator = new LivingMemoryDreamCoordinator(
        {
            run: async (_presetId, _logger, _signal, input) => {
                assert.ok(input?.mode === 'post-extraction')
                started.push(input.memoryIds)
                if (started.length === 1) await first
                return createDreamRunResult()
            }
        },
        { countActiveEntries: async () => 1 },
        logger
    )
    coordinator.queueAfterExtraction(scope.presetId, ['x'], record)
    coordinator.queueAfterExtraction(scope.presetId, ['y'], record)
    await waitFor(() => started.length === 1, 'first post-extraction task')
    assert.equal(
        (await coordinator.start(scope.presetId)).reason,
        'preset-locked'
    )
    release()
    await waitFor(() => started.length === 2, 'second post-extraction task')
    await coordinator.stop()
    assert.deepEqual(started, [['x'], ['y']])
    coordinator.queueAfterExtraction(scope.presetId, ['z'], record)
    assert.deepEqual(started, [['x'], ['y']])
    assert.deepEqual(ended, ['提取后整理', '提取后整理'])
})
