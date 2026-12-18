import type { MemoryNode } from '../src/contracts/webui.ts'

interface Point { x: number; y: number; z: number }

export interface Dot extends Point {
    key: string
    born: number
    memory?: MemoryNode
    links: number[]
}

export interface Hit extends Point {
    dot: Dot
    radius: number
    connections: number
}

export const initialCamera = () => ({ x: 0, y: 0, zoom: 1, yaw: 0, pitch: -0.24 })
export type Camera = ReturnType<typeof initialCamera>

export function globeRadius(canvas: HTMLCanvasElement, zoom: number) {
    return Math.min(canvas.clientWidth, canvas.clientHeight) * 0.448 * zoom
}

const golden = Math.PI * (3 - Math.sqrt(5))
const circle = Math.PI * 2

// 两组斐波那契球面错开经度。回放沿用完整布局，新节点出现时已有节点保持原位。
function surface(index: number, total: number, offset: number): Point {
    const y = 1 - (2 * index + 1) / total
    const r = Math.sqrt(1 - y * y)
    const angle = index * golden + offset
    return { x: Math.sin(angle) * r, y, z: Math.cos(angle) * r }
}

export function layout(nodes: MemoryNode[]) {
    const userCount = new Set(nodes.flatMap(node => node.speakerKeys)).size
    const users = new Map<string, number>()
    const last = new Map<string, number>()
    const dots: Dot[] = []
    // 每条边只存一次，指向更早出现的节点。回放到任意位置都能直接取前缀。
    nodes.forEach((memory, born) => {
        const links: number[] = []
        for (const key of memory.speakerKeys) {
            if (!users.has(key)) {
                const position = surface(users.size, userCount, 0)
                users.set(key, dots.length)
                dots.push({ ...position, key, born, links: [] })
            }
            links.push(users.get(key)!)
        }
        // 只连接同一关键词的相邻记忆，避免高频词生成两两连线。
        for (const word of memory.keywords) {
            const previous = last.get(word)
            if (previous !== undefined && !links.includes(previous)) links.push(previous)
            last.set(word, dots.length)
        }
        dots.push({ ...surface(born, nodes.length, 1.2), key: memory.id, memory, born, links })
    })
    return dots
}

export function draw(canvas: HTMLCanvasElement, dots: Dot[], count: number, camera: Camera, avatars: ReadonlyMap<string, HTMLDivElement>, hint?: Hit): Hit[] {
    const ctx = canvas.getContext('2d')!
    const { clientWidth: width, clientHeight: height } = canvas
    const active = hint?.dot
    const cx = width / 2 + camera.x
    const cy = height / 2 + camera.y
    const r = globeRadius(canvas, camera.zoom)
    const cos = Math.cos(camera.yaw), sin = Math.sin(camera.yaw)
    const cp = Math.cos(camera.pitch), sp = Math.sin(camera.pitch)
    const size = Math.min(13, Math.max(2, r * Math.min(0.04, 0.36 / Math.sqrt(dots.length))))
    const avatarSize = Math.min(24, Math.max(16, r * 0.073))
    const points: Hit[] = []
    let edges = 0
    for (const dot of dots) {
        if (dot.born >= count) break
        const depth = dot.z * cos - dot.x * sin
        const z = depth * cp + dot.y * sp
        // 相机距球心 5 个半径，投影后球体的外轮廓半径仍为 r。
        const scale = r * Math.sqrt(24) / (5 - z)
        const radius = dot.memory
            ? size * (0.65 + (dot.memory.importance ?? 0.5) * 0.75) * (0.74 + z * 0.38)
            : avatarSize * (1 + z * 0.2)
        points.push({
            dot, connections: dot.links.length,
            x: cx + (dot.x * cos + dot.z * sin) * scale,
            y: cy + (dot.y * cp - depth * sp) * scale,
            z, radius
        })
        edges += dot.links.length
        for (const index of dot.links) points[index]!.connections++
    }

    const ink = getComputedStyle(canvas).color
    ctx.clearRect(0, 0, width, height)
    ctx.save()
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, circle)
    const shell = ctx.createRadialGradient(cx - r * 0.24, cy - r * 0.32, r * 0.12, cx, cy, r)
    shell.addColorStop(0, 'transparent')
    shell.addColorStop(0.84, ink)
    shell.addColorStop(1, 'transparent')
    ctx.globalAlpha = 0.046
    ctx.fillStyle = shell
    ctx.fill()
    ctx.strokeStyle = ink
    ctx.globalAlpha = 0.105
    ctx.stroke()
    ctx.fillStyle = ink

    const related = new Set<Dot>()
    // 同一用户关联数百条记忆时，压低每条线的亮度，保留每个端点。
    const density = (100 / Math.max(100, edges)) ** 0.75
    const emphasis = hint ? Math.sqrt(10 / Math.max(10, hint.connections)) : 1
    ctx.save()
    ctx.clip()
    for (const p of points) {
        for (const index of p.dot.links) {
            const q = points[index]!
            const selected = p.dot === active || q.dot === active
            if (active && !selected) continue
            if (selected) {
                related.add(p.dot)
                related.add(q.dot)
            }
            // 控制点在弦中点与球心之间，曲线始终位于透明球内部。
            const k = q.dot.memory ? 0.46 : 0.36
            ctx.beginPath()
            ctx.moveTo(p.x, p.y)
            ctx.quadraticCurveTo(cx + (p.x + q.x - 2 * cx) * k, cy + (p.y + q.y - 2 * cy) * k, q.x, q.y)
            ctx.globalAlpha = selected ? 0.46 * emphasis : density * (0.105 + (p.z + q.z) * 0.041)
            ctx.lineWidth = selected ? 0.8 + emphasis * 0.6 : 0.8
            ctx.stroke()
        }
    }
    ctx.restore()

    const latest = !active && points.length < dots.length ? points.at(-1)!.dot : undefined
    function marker({ dot, x, y, z, radius }: Hit) {
        const selected = dot === active
        const near = related.has(dot)
        let opacity = 0.12 + 0.72 * ((z + 1) / 2) ** 1.6
        if (!dot.memory) opacity = 0.86 + 0.14 * z
        if (active) opacity = near ? 0.6 + emphasis * 0.35 : opacity * 0.22
        if (selected || dot === latest) opacity = 1
        if (!dot.memory) {
            const { style } = avatars.get(dot.key)!
            style.transform = `translate(${x - 16}px, ${y - 16}px) scale(${radius / 19.5})`
            style.setProperty('--depth-opacity', String(opacity))
            return
        }
        ctx.globalAlpha = opacity
        ctx.beginPath()
        ctx.arc(x, y, radius, 0, circle)
        ctx.fill()
        if (dot === latest) {
            ctx.beginPath()
            ctx.arc(x, y, radius + 7, 0, circle)
            ctx.globalAlpha = 0.15
            ctx.fill()
        }
        if (selected) {
            ctx.beginPath()
            ctx.arc(x, y, radius + 5, 0, circle)
            ctx.lineWidth = 2
            ctx.stroke()
        }
    }
    for (const point of points) if (point.z < 0) marker(point)
    for (const point of points) if (point.z >= 0) marker(point)
    ctx.restore()
    return points
}
