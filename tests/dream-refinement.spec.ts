import { it } from 'node:test'
import assert from 'node:assert/strict'
import { refineDreamPlan } from '../src/service/workflows/dream/semantic/refine.ts'
import { type DreamPlanLabels, type DreamSparseGraph } from '../src/service/workflows/dream/semantic/types.ts'

it('matches exhaustive objective changes for the first accepted move or swap', () => {
    // 六点小图可穷举锚点的所有合法操作，独立重算目标以核验交换互边项。
    for (let seed = 1; seed <= 24; seed++) {
        const n = 6
        const weights = Array.from({ length: n }, () => new Float32Array(n))
        let random = seed
        for (let u = 0; u < n; u++) {
            for (let v = u + 1; v < n; v++) {
                random = (Math.imul(random, 1664525) + 1013904223) >>> 0
                weights[u][v] = weights[v][u] = Math.fround(
                    random / 0x1_0000_0000
                )
            }
        }
        const original = new Uint32Array([0, 0, 1, 1, 2, 2])
        const objective = (labels: Uint32Array) => {
            let total = 0
            for (let u = 0; u < n; u++)
                for (let v = u + 1; v < n; v++) {
                    if (labels[u] === labels[v]) total += weights[u][v]
                }
            return total
        }
        let best = objective(original)
        for (const group of [1, 2]) {
            const moved = original.slice()
            moved[0] = group
            best = Math.max(best, objective(moved))
            for (let v = 2; v < n; v++) {
                if (original[v] !== group) continue
                const swapped = original.slice()
                swapped[0] = group
                swapped[v] = 0
                best = Math.max(best, objective(swapped))
            }
        }
        if (best === objective(original)) continue
        const graph: DreamSparseGraph = {
            offsets: Uint32Array.from({ length: n + 1 }, (_, i) => i * (n - 1)),
            neighbors: new Uint32Array(n * (n - 1)),
            weights: new Float32Array(n * (n - 1)),
            topNeighbors: new Uint32Array(n * (n - 1)),
            topWeights: new Float32Array(n * (n - 1)),
            q: n - 1
        }
        for (let u = 0; u < n; u++) {
            let edge = graph.offsets[u]
            for (let v = 0; v < n; v++) {
                if (u === v) continue
                graph.neighbors[edge] = graph.topNeighbors[edge] = v
                graph.weights[edge] = graph.topWeights[edge++] = weights[u][v]
            }
        }
        const plan: DreamPlanLabels = {
            labels: original.slice(),
            sizes: new Uint32Array([2, 2, 2]),
            clusterCount: 3
        }
        // 首个锚点及四个交换伙伴各扫描一次，随后通过边访问上限结束搜索。
        const result = refineDreamPlan(graph, plan, () => {}, (n - 1) * graph.q)
        assert.equal(result.acceptedMoves + result.acceptedSwaps, 1)
        assert.equal(objective(result.plan.labels), best)
        const counts = [0, 0, 0]
        result.plan.labels.forEach((label) => counts[label]++)
        assert.deepEqual([...result.plan.sizes], counts)
        assert.ok(counts.every((count) => count > 0 && count <= 30))
    }
})
