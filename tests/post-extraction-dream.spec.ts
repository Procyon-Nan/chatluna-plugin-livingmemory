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
    createCapturedLogger,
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
    trace.beginGroup([createMemoryEntry('a'), createMemoryEntry('b')], [])
    trace.change('合并', ['a', 'b'], [createMemoryEntry('c')])
    trace.change('更新', ['c'], [{ ...createMemoryEntry('c'), summary: '更新摘要', content: '更新结果' }])
    trace.change('拆分', ['c'], [createMemoryEntry('g'), createMemoryEntry('h')])
    trace.change('归档', ['h'], [])
    trace.endGroup()
    trace.beginGroup([createMemoryEntry('d'), createMemoryEntry('f')], [])
    trace.endGroup()
    trace.finish({ ...createDreamRunResult(), merged: 1, updated: 1, untouchedSeedIds: ['e'] }, ['a', 'd', 'e'])
    assert.ok(summary.includes('新记忆 3 条 · 分组 2 组 · 未整理 1 条'))
    assert.match(summary, /第 1 组.*新记忆.*summary-a.*关联记忆.*summary-b.*合并记忆/su)
    assert.match(summary, /合并前 · 2 条.*summary-a.*summary-b.*合并后 · 1 条.*summary-c/su)
    assert.match(summary, /更新前 · 1 条.*content-c.*更新后 · 1 条.*更新摘要.*更新结果/su)
    assert.match(summary, /拆分前 · 1 条.*更新摘要.*更新结果.*拆分后 · 2 条.*summary-g.*summary-h/su)
    assert.match(summary, /归档记忆.*类别.*summary-h.*content-h.*关联用户/su)
    assert.match(summary, /第 2 组.*content-d.*content-f.*全部保留.*未参与整理.*summary-e.*content-e/su)
})

it('lists seeds that never started when planning fails', () => {
    let summary = ''
    const trace = new PostExtractionTrace({
        async call() {}, async result() {},
        async end(event) { summary = event.summary! }
    }, new Map([['user', { speakerLabel: '小林' }]]))
    trace.setSeeds([{ ...createMemoryEntry('a'), speakerKeys: ['user'] }])
    trace.finish({ ...createDreamRunResult(), status: 'failed', error: 'search failed' }, ['a'])
    assert.match(summary, /未参与整理 · 1 条.*summary-a.*content-a.*关联用户\*\*：小林/su)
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
    const captured = createCapturedLogger()
    const coordinator = new LivingMemoryDreamCoordinator(
        {
            run: async (_presetId, _signal, input) => {
                assert.ok(input?.mode === 'post-extraction')
                started.push(input.memoryIds)
                if (started.length === 1) await first
                return createDreamRunResult()
            }
        },
        { countActiveEntries: async () => 1 },
        captured.logger
    )
    coordinator.queueAfterExtraction(scope.presetId, ['x'], record, new Map())
    coordinator.queueAfterExtraction(scope.presetId, ['y'], record, new Map())
    await waitFor(() => started.length === 1, 'first post-extraction task')
    assert.equal(
        (await coordinator.start(scope.presetId)).reason,
        'preset-locked'
    )
    release()
    await waitFor(() => started.length === 2, 'second post-extraction task')
    await coordinator.stop()
    assert.deepEqual(started, [['x'], ['y']])
    coordinator.queueAfterExtraction(scope.presetId, ['z'], record, new Map())
    assert.deepEqual(started, [['x'], ['y']])
    assert.deepEqual(ended, ['提取后整理', '提取后整理'])
    assert.deepEqual(captured.info, [])
})
