import * as React from 'react'
import { toast, useLive, useMediaQuery, useRootContext, useStore, useTranslate } from '@chatluna/ui-client/client'
import { Badge, Button, Card, EmptyState, Picker, Skeleton } from '@chatluna/ui-kit'
import { ChevronDownIcon, CircleUserRoundIcon, UsersIcon } from 'lucide-react'
import type { MemoryListFilter } from '../src/contracts/rpc.ts'
import { ReplayArc } from './replay-arc.tsx'
import { SpeakerAvatar } from './speaker-avatar.tsx'
import type { LivingMemorySpeakerView, MemoryNode } from '../src/contracts/webui.ts'
import { MemoryEntryEditor } from './memory-entry-editor.tsx'
import { draw, globeRadius, layout, type Dot, type Hit } from './memory-space.ts'

type Directory = ReadonlyMap<string, LivingMemorySpeakerView>
const day = (node: MemoryNode) => new Date(node.createdAt).toLocaleDateString()

export function MemoryExplorer({ filter }: { filter: MemoryListFilter }) {
    const { data: speakers } = useLive('livingmemory.speakers', { presetId: filter.presetId })
    const directory = React.useMemo(() => new Map(speakers?.map(s => [s.speakerKey, s])), [speakers])
    const t = useTranslate('livingmemory')
    const { data, error } = useLive('livingmemory.nodes', filter)
    const [selected, select] = React.useState<string>()
    const [focus, setFocus] = React.useState('')
    const nodes = React.useMemo(() => {
        if (!data) return []
        return focus ? data.filter(node => node.speakerKeys.includes(focus)) : data
    }, [data, focus])

    if (error) return <EmptyState title={error} />
    if (!data) return <Skeleton className="flex-1" />
    if (!nodes.length) return (
        <EmptyState title={t('entries.empty')} actions={focus && (
            <Button variant="outline" onClick={() => setFocus('')}>{t('entries.everyone')}</Button>
        )} />
    )
    return (
        <div className="@container flex min-h-72 flex-1 flex-col">
            <div className="flex shrink-0">
                <UserPicker nodes={data} directory={directory} focus={focus} onPick={setFocus} />
            </div>
            <Globe key={focus} focus={focus} nodes={nodes} directory={directory} paused={!!selected}
                onActivate={dot => {
                    if (dot.memory) select(dot.key)
                    else setFocus(dot.key === focus ? '' : dot.key)
                }} />
            {selected && <EntryDetails presetId={filter.presetId} id={selected} close={() => select(undefined)} />}
        </div>
    )
}

function EntryDetails({ presetId, id, close }: { presetId: string; id: string; close(): void }) {
    const { data, error } = useLive('livingmemory.entry', { presetId, id })
    React.useEffect(() => {
        if (error) toast.error(error)
        if (data === null || error) close()
    }, [data, error, close])
    return data && <MemoryEntryEditor presetId={presetId} entry={data} onSaved={close} onClose={close} />
}

function UserPicker({ nodes, directory, focus, onPick }: {
    nodes: MemoryNode[]; directory: Directory; focus: string; onPick(key: string): void
}) {
    const t = useTranslate('livingmemory')
    const [open, setOpen] = React.useState(false)
    const items = React.useMemo(() => {
        const counts = new Map<string, number>()
        for (const node of nodes) {
            for (const key of node.speakerKeys) counts.set(key, (counts.get(key) ?? 0) + 1)
        }
        return Array.from(counts, ([value, count]) => ({
            value, group: 'users', label: directory.get(value)?.speakerLabel ?? value, badge: String(count)
        }))
    }, [nodes, directory])
    const everyone = t('entries.everyone')
    return (
        <Picker open={open} onOpenChange={setOpen} groups={[{ id: 'users', label: '' }]}
            items={[{ value: '', group: 'users', label: everyone, badge: String(nodes.length) }, ...items]}
            selected={[focus]} onSelect={key => { setOpen(false); onPick(key) }}
            placeholder={t('entries.findUser')} empty={t('profiles.noMatch')}
            trigger={
                <Button size="sm" variant="ghost" className="min-w-0 shrink px-1.5 @max-[21rem]:px-0.5" disabled={!items.length}>
                    <UsersIcon className="@max-[21rem]:hidden" /><span className="truncate">{focus ? directory.get(focus)?.speakerLabel : everyone}</span><ChevronDownIcon />
                </Button>
            } />
    )
}

interface GlobeProps {
    focus: string
    nodes: MemoryNode[]
    directory: Directory
    paused: boolean
    onActivate(dot: Dot): void
}

function Globe({ focus, nodes, directory, paused, onActivate }: GlobeProps) {
    const t = useTranslate('livingmemory')
    const canvas = React.useRef<HTMLCanvasElement>(null)
    const camera = React.useRef({ yaw: 0, pitch: -0.24 })
    const hits = React.useRef<Hit[]>([])
    const drag = React.useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null)
    const [preview, setPreview] = React.useState<{ hit: Hit; style: React.CSSProperties }>()
    const hint = preview?.hit
    const reduced = useMediaQuery('(prefers-reduced-motion: reduce)')
    const theme = useStore(useRootContext().theme.state, state => state.resolved)
    const dots = React.useMemo(() => layout(nodes), [nodes])

    const avatars = React.useRef(new Map<string, HTMLDivElement>()).current
    const users = React.useMemo(() => dots.filter(dot => !dot.memory), [dots])

    const stage = React.useRef<HTMLDivElement>(null)
    const [frame, setFrame] = React.useState({ radius: 0, width: 0, height: 0, side: false })
    const [limit, setLimit] = React.useState(Infinity)
    const [playing, setPlaying] = React.useState(false)
    const count = Math.min(limit, nodes.length)

    function seek(value: number) {
        setPlaying(false)
        setLimit(value === nodes.length ? Infinity : value)
    }

    React.useEffect(() => {
        if (!playing) return
        if (count === nodes.length) return seek(count)
        const timer = setTimeout(() => setLimit(count + 1), Math.max(45, 6000 / nodes.length))
        return () => clearTimeout(timer)
    }, [playing, count, nodes.length])

    function paint(preview?: Hit) {
        hits.current = draw(canvas.current!, dots, count, camera.current, avatars, preview)
    }

    const refresh = React.useEffectEvent(() => paint(hint))
    React.useLayoutEffect(() => {
        const el = canvas.current!
        const container = stage.current!
        const observer = new ResizeObserver(() => {
            const width = el.clientWidth
            const height = el.clientHeight
            const side = width >= container.clientHeight + 296
            setFrame({ radius: globeRadius(el), width, height, side })
            const ratio = window.devicePixelRatio
            el.width = width * ratio
            el.height = height * ratio
            el.getContext('2d')!.setTransform(ratio, 0, 0, ratio, 0, 0)
            setPreview(undefined)
            refresh()
        })
        observer.observe(container)
        observer.observe(el)
        return () => observer.disconnect()
    }, [])

    React.useLayoutEffect(() => { setPreview(undefined) }, [dots, count])

    React.useLayoutEffect(() => { refresh() }, [dots, count, theme, hint])

    React.useEffect(() => {
        if (reduced || paused || hint) return
        let last = performance.now()
        let frame: number
        function animate(now: number) {
            if (now - last >= 30) {
                if (!drag.current && canvas.current!.clientWidth) {
                    camera.current.yaw += Math.min(now - last, 100) * 0.000085
                    refresh()
                }
                last = now
            }
            frame = requestAnimationFrame(animate)
        }
        frame = requestAnimationFrame(animate)
        return () => cancelAnimationFrame(frame)
    }, [reduced, paused, hint])

    function show(hit: Hit | undefined) {
        if (hit?.dot === hint?.dot) return
        setPreview(hit && { hit, style: placePreview(hit, canvas.current!) })
    }

    function hit(event: React.PointerEvent<HTMLCanvasElement>) {
        const { offsetX, offsetY } = event.nativeEvent
        const reach = event.pointerType === 'touch' ? 16 : 8
        let best: Hit | undefined
        let distance = Infinity
        for (let i = hits.current.length - 1; i >= 0; i--) {
            const point = hits.current[i]!
            const d = Math.hypot(point.x - offsetX, point.y - offsetY)
            if (!point.dot.memory && d <= point.radius) return point
            if (d > Math.max(reach, point.radius + 3)) continue
            if (d < distance) {
                best = point
                distance = d
            }
        }
        return best
    }

    function start(event: React.PointerEvent<HTMLCanvasElement>) {
        if (event.button !== 0) return
        if (drag.current) {
            drag.current.moved = true
            return
        }
        event.currentTarget.setPointerCapture(event.pointerId)
        setPreview(undefined)
        const { offsetX: x, offsetY: y } = event.nativeEvent
        drag.current = { id: event.pointerId, x, y, moved: false }
    }

    function move(event: React.PointerEvent<HTMLCanvasElement>) {
        const previous = drag.current
        if (!previous) {
            if (!playing && event.pointerType !== 'touch') show(hit(event))
            return
        }
        if (previous.id !== event.pointerId) return
        const { offsetX: x, offsetY: y } = event.nativeEvent
        const dx = x - previous.x
        const dy = y - previous.y
        if (!previous.moved && Math.hypot(dx, dy) < 4) return
        drag.current = { id: event.pointerId, x, y, moved: true }
        const radius = globeRadius(event.currentTarget)
        camera.current.yaw += dx / radius
        camera.current.pitch -= dy / radius
        paint()
    }

    function end(event: React.PointerEvent<HTMLCanvasElement>) {
        const pointer = drag.current
        if (pointer?.id !== event.pointerId) return
        drag.current = null
        if (!pointer.moved) activate(hit(event))
    }

    function activate(point: Hit | undefined) {
        setPreview(undefined)
        if (!point) return
        setPlaying(false)
        onActivate(point.dot)
    }

    function navigate(event: React.KeyboardEvent) {
        if (event.key === 'Escape') return setPreview(undefined)
        if (event.key === 'Enter' && hint) return activate(hint)
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const points = hits.current
        const step = event.key === 'ArrowRight' ? 1 : -1
        if (!hint) return show(points.at(step > 0 ? 0 : -1))
        const index = points.findIndex(p => p.dot === hint.dot)
        show(points[(index + step + points.length) % points.length])
    }

    return (
        <div ref={stage} className="relative min-h-0 flex-1">
            <div className="absolute inset-x-0 top-0 overflow-hidden" style={{ bottom: frame.side ? 0 : 72 }}>
                <canvas ref={canvas} tabIndex={0} aria-label={t('entries.globeView')} onKeyDown={navigate}
                    className="absolute inset-0 size-full touch-none cursor-grab outline-offset-[-2px] active:cursor-grabbing"
                    style={{ cursor: hint ? 'pointer' : undefined }}
                    onPointerDown={start} onPointerMove={move} onPointerUp={end}
                    onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) drag.current = null }}
                    onPointerLeave={() => setPreview(undefined)}
                    onBlur={() => setPreview(undefined)} />
                {users.map(({ key, born }) => {
                    if (born >= count) return null
                    const speaker = directory.get(key)
                    return (
                        <div key={key} className="livingmemory-globe-avatar pointer-events-none absolute left-0 top-0 rounded-full bg-background"
                            data-focused={key === focus || undefined}
                            data-hovered={hint?.dot.key === key || undefined}
                            ref={el => {
                                if (el) avatars.set(key, el)
                                else avatars.delete(key)
                            }}>
                            {speaker ? <SpeakerAvatar speaker={speaker} /> : <CircleUserRoundIcon className="size-8" />}
                        </div>
                    )
                })}
                {preview && <Preview {...preview} directory={directory} />}
            </div>
            {frame.width > 0 && nodes.length > 1 && <ReplayArc stage={stage} frame={frame} reduced={reduced} count={count}
                total={nodes.length} timestamp={nodes[count - 1]!.createdAt} playing={playing} onSeek={seek}
                onPlay={() => {
                    if (count === nodes.length) setLimit(1)
                    setPlaying(!playing)
                }} />}
        </div>
    )
}

function placePreview({ x, y, radius }: Hit, canvas: HTMLCanvasElement): React.CSSProperties {
    const gap = radius + 14
    const { clientWidth: width, clientHeight: height } = canvas
    const margin = width / 2 - globeRadius(canvas)
    const position: React.CSSProperties = { left: `clamp(min(9rem, 50%), ${x}px, max(100% - 9rem, 50%))` }
    if (margin > 300) {
        position.left = 152
        position.top = `clamp(4rem, ${y}px, 100% - 4rem)`
        position.translate = '-50% -50%'
    } else if (y < height / 2) position.top = y + gap
    else position.bottom = height - y + gap
    return position
}

function Preview({ hit, directory, style }: { hit: Hit; directory: Directory; style: React.CSSProperties }) {
    const t = useTranslate('livingmemory')
    const { memory, key } = hit.dot
    return (
        <Card size="sm" className="pointer-events-none absolute w-max max-w-[min(17rem,90%)] -translate-x-1/2 gap-1 px-3 shadow-popup"
            style={style} role="status">
            {memory ? <>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Badge variant="secondary">{t(`type.${memory.type}`)}</Badge>
                    {day(memory)}
                    {memory.status === 'archived' && t('status.archived')}
                </div>
                <span className="line-clamp-2 [overflow-wrap:anywhere]">{memory.label}</span>
                {memory.speakerKeys.length > 0 && <span className="truncate text-xs text-muted-foreground">
                    {memory.speakerKeys.map(key => directory.get(key)?.speakerLabel).join(', ')}
                </span>}
            </> : <>
                <span className="truncate font-medium">{directory.get(key)?.speakerLabel}</span>
                <span className="text-xs text-muted-foreground">{t('entries.linked', { count: hit.connections })}</span>
            </>}
        </Card>
    )
}
