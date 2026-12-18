import * as React from 'react'
import { toast, useLive, useMediaQuery, useRootContext, useStore, useTranslate } from '@chatluna/ui-client/client'
import { useStored } from '@chatluna/ui-storage'
import {
    Badge, Button, Card, EmptyState, Picker, Popover, PopoverContent, PopoverTrigger,
    Separator, Skeleton, Switch, Tooltip, TooltipContent, TooltipTrigger
} from '@chatluna/ui-kit'
import {
    ChevronDownIcon, CircleUserRoundIcon, CircleHelpIcon, DotIcon, MinusIcon,
    PlusIcon, Rotate3dIcon, RotateCcwIcon, UsersIcon
} from 'lucide-react'
import type { MemoryListFilter } from '../src/contracts/rpc.ts'
import { ReplayArc, type ReplayProps } from './replay-arc.tsx'
import { SpeakerAvatar } from './speaker-avatar.tsx'
import type { LivingMemorySpeakerView, MemoryNode } from '../src/contracts/webui.ts'
import { MemoryEntryEditor } from './memory-entry-editor.tsx'
import { draw, globeRadius, initialCamera, layout, type Camera, type Dot, type Hit } from './memory-space.ts'

type Directory = ReadonlyMap<string, LivingMemorySpeakerView>
const day = (node: MemoryNode) => new Date(node.createdAt).toLocaleDateString()

export function MemoryExplorer({ filter }: { filter: MemoryListFilter }) {
    const { data: speakers } = useLive('livingmemory.speakers', { presetId: filter.presetId })
    const directory = React.useMemo(() => new Map(speakers?.map(s => [s.speakerKey, s])), [speakers])
    const t = useTranslate('livingmemory')
    const { data, error } = useLive('livingmemory.nodes', filter)
    const [selected, select] = React.useState<string>()
    const [focus, setFocus] = React.useState('')
    const [limit, setLimit] = React.useState(Infinity)
    const [playing, setPlaying] = React.useState(false)
    const nodes = React.useMemo(() => {
        if (!data) return []
        return focus ? data.filter(node => node.speakerKeys.includes(focus)) : data
    }, [data, focus])
    const count = Math.min(limit, nodes.length)

    function focusUser(key: string) {
        setPlaying(false)
        setLimit(Infinity)
        setFocus(key)
    }

    React.useEffect(() => {
        if (!playing) return
        if (count === nodes.length) {
            setPlaying(false)
            setLimit(Infinity)
            return
        }
        const timer = setTimeout(() => setLimit(count + 1), Math.max(45, 6000 / nodes.length))
        return () => clearTimeout(timer)
    }, [playing, count, nodes.length])

    if (error) return <EmptyState title={error} />
    if (!data) return <Skeleton className="flex-1" />
    if (!nodes.length) return (
        <EmptyState title={t('entries.empty')} actions={focus && (
            <Button variant="outline" onClick={() => focusUser('')}>{t('entries.everyone')}</Button>
        )} />
    )
    return (
        <div className="@container flex min-h-72 flex-1 flex-col">
            <Globe key={focus} focus={focus} nodes={nodes} count={count} directory={directory} paused={!!selected} playing={playing}
                picker={<UserPicker nodes={data} directory={directory} focus={focus} onPick={focusUser} />}
                onActivate={dot => {
                    if (!dot.memory) return focusUser(dot.key === focus ? '' : dot.key)
                    setPlaying(false)
                    select(dot.key)
                }}
                onSeek={value => {
                    setPlaying(false)
                    setLimit(value === nodes.length ? Infinity : value)
                }}
                onPlay={() => {
                    if (count === nodes.length) setLimit(1)
                    setPlaying(!playing)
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

function IconButton({ label, onClick, children }: { label: string; onClick(): void; children: React.ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="icon" aria-label={label} onClick={onClick} />}>
                {children}
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    )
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

interface GlobeProps extends ReplayProps {
    focus: string
    nodes: MemoryNode[]
    directory: Directory
    paused: boolean
    picker: React.ReactNode
    onActivate(dot: Dot): void
}

function Globe({ focus, nodes, count, directory, paused, playing, picker, onActivate, onSeek, onPlay }: GlobeProps) {
    const t = useTranslate('livingmemory')
    const canvas = React.useRef<HTMLCanvasElement>(null)
    const camera = React.useRef(initialCamera())
    const hits = React.useRef<Hit[]>([])
    const pointers = React.useRef(new Map<number, { x: number; y: number; moved: boolean }>()).current
    const [preview, setPreview] = React.useState<{ hit: Hit; style: React.CSSProperties }>()
    const hint = preview?.hit
    const reduced = useMediaQuery('(prefers-reduced-motion: reduce)')
    const [autoRotate, setRotate] = useStored('livingmemory.rotateGlobe', value =>
        typeof value === 'boolean' ? value : undefined)
    const rotate = autoRotate ?? !reduced
    const theme = useStore(useRootContext().theme.state, state => state.resolved)
    const dots = React.useMemo(() => layout(nodes), [nodes])

    const avatars = React.useRef(new Map<string, HTMLDivElement>()).current
    const users = React.useMemo(() => dots.filter(dot => !dot.memory), [dots])

    const stage = React.useRef<HTMLDivElement>(null)
    const [frame, setFrame] = React.useState({ radius: 0, width: 0, height: 0, side: false })
    const [compact, setCompact] = React.useState(false)

    function paint(preview?: Hit) {
        hits.current = draw(canvas.current!, dots, count, camera.current, avatars, preview)
    }

    function reset() {
        camera.current = initialCamera()
        setCompact(false)
        setPreview(undefined)
        paint()
    }

    // 平移和缩放后让球体仍覆盖画布中心，避免放大时把整颗球移出视野。
    function constrain() {
        const c = camera.current
        const distance = Math.hypot(c.x, c.y)
        setCompact(c.zoom > 1 || distance > 0)
        const limit = globeRadius(canvas.current!, c.zoom) * 0.95
        if (distance > limit) {
            c.x *= limit / distance
            c.y *= limit / distance
        }
    }

    function zoom(factor: number, x = 0, y = 0) {
        const c = camera.current
        const next = Math.max(0.5, Math.min(6, c.zoom * factor))
        c.x = x + (c.x - x) * next / c.zoom
        c.y = y + (c.y - y) * next / c.zoom
        c.zoom = next
        constrain()
        setPreview(undefined)
        paint()
    }

    const refresh = React.useEffectEvent(() => paint(hint))
    const wheel = React.useEffectEvent((event: WheelEvent) => {
        const el = canvas.current!
        event.preventDefault()
        zoom(Math.exp(-event.deltaY / 550), event.offsetX - el.clientWidth / 2, event.offsetY - el.clientHeight / 2)
    })

    React.useLayoutEffect(() => {
        const el = canvas.current!
        const container = stage.current!
        const observer = new ResizeObserver(() => {
            const width = el.clientWidth
            const height = el.clientHeight
            const side = width >= container.clientHeight + 296
            setFrame({ radius: globeRadius(el, 1), width, height, side })
            const ratio = window.devicePixelRatio
            el.width = el.clientWidth * ratio
            el.height = el.clientHeight * ratio
            el.getContext('2d')!.setTransform(ratio, 0, 0, ratio, 0, 0)
            constrain()
            setPreview(undefined)
            refresh()
        })
        observer.observe(container)
        observer.observe(el)
        el.addEventListener('wheel', wheel, { passive: false })
        return () => {
            observer.disconnect()
            el.removeEventListener('wheel', wheel)
        }
    }, [])

    React.useLayoutEffect(() => { setPreview(undefined) }, [dots, count])

    React.useLayoutEffect(() => { refresh() }, [dots, count, theme, hint])

    React.useEffect(() => {
        if (!rotate || paused || hint) return
        let last = performance.now()
        let frame: number
        function animate(now: number) {
            if (now - last >= 30) {
                if (!pointers.size && canvas.current!.clientWidth) {
                    camera.current.yaw += Math.min(now - last, 100) * 0.000085
                    refresh()
                }
                last = now
            }
            frame = requestAnimationFrame(animate)
        }
        frame = requestAnimationFrame(animate)
        return () => cancelAnimationFrame(frame)
    }, [rotate, paused, hint, pointers])

    function show(hit: Hit | undefined) {
        if (hit?.dot === hint?.dot) return
        setPreview(hit && { hit, style: placePreview(hit, canvas.current!, camera.current) })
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
        event.currentTarget.setPointerCapture(event.pointerId)
        setPreview(undefined)
        // 第二根手指按下后，两次抬手都不再视为点击。
        for (const point of pointers.values()) point.moved = true
        const { offsetX: x, offsetY: y } = event.nativeEvent
        pointers.set(event.pointerId, { x, y, moved: pointers.size > 0 })
    }

    function move(event: React.PointerEvent<HTMLCanvasElement>) {
        const previous = pointers.get(event.pointerId)
        if (!previous) {
            if (!playing && event.pointerType !== 'touch') show(hit(event))
            return
        }
        const { offsetX: x, offsetY: y } = event.nativeEvent
        const dx = x - previous.x
        const dy = y - previous.y
        if (!previous.moved && Math.hypot(dx, dy) < 4) return
        const el = event.currentTarget
        pointers.set(event.pointerId, { x, y, moved: true })
        if (pointers.size === 2) {
            const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)![1]
            const before = Math.hypot(previous.x - other.x, previous.y - other.y)
            const after = Math.hypot(x - other.x, y - other.y)
            zoom(after / Math.max(1, before), (x + other.x - el.clientWidth) / 2, (y + other.y - el.clientHeight) / 2)
            return
        }
        const c = camera.current
        if (event.shiftKey) {
            c.x += dx
            c.y += dy
            constrain()
        } else {
            const speed = 1 / globeRadius(el, c.zoom)
            c.yaw += dx * speed
            c.pitch -= dy * speed
        }
        paint()
    }

    function end(event: React.PointerEvent<HTMLCanvasElement>) {
        const pointer = pointers.get(event.pointerId)
        pointers.delete(event.pointerId)
        if (pointer && !pointer.moved) activate(hit(event))
    }

    function activate(point: Hit | undefined) {
        setPreview(undefined)
        if (point) onActivate(point.dot)
    }

    function navigate(event: React.KeyboardEvent) {
        if (event.key === 'Escape') return setPreview(undefined)
        if (event.key === 'Enter' && hint) return activate(hint)
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const { clientWidth, clientHeight } = canvas.current!
        const points = hits.current.filter(p => p.x >= 0 && p.x <= clientWidth && p.y >= 0 && p.y <= clientHeight)
        if (!points.length) return
        const step = event.key === 'ArrowRight' ? 1 : -1
        if (!hint) return show(points.at(step > 0 ? 0 : -1))
        const index = points.findIndex(p => p.dot === hint.dot)
        show(points[(index + step + points.length) % points.length])
    }

    return (
        <>
            <div className="flex shrink-0 items-center justify-between gap-1">
                {picker}
                <div className="flex shrink-0 items-center text-muted-foreground @md:gap-0.5">
                    <label className="flex cursor-pointer items-center gap-2 px-2 text-xs @max-[24rem]:px-1">
                        <Rotate3dIcon className="size-4 @min-[24rem]:hidden" />
                        <span className="@max-[24rem]:sr-only">{t('entries.rotate')}</span>
                        <Switch size="sm" checked={rotate} onCheckedChange={setRotate} />
                    </label>
                    <Separator orientation="vertical" className="mx-1 my-1.5" />
                    <IconButton label={t('entries.zoomOut')} onClick={() => zoom(1 / 1.25)}><MinusIcon /></IconButton>
                    <IconButton label={t('entries.zoomIn')} onClick={() => zoom(1.25)}><PlusIcon /></IconButton>
                    <IconButton label={t('entries.reset')} onClick={reset}><RotateCcwIcon /></IconButton>
                    <Popover>
                        <PopoverTrigger render={<Button variant="ghost" size="icon" aria-label={t('entries.help')} />}>
                            <CircleHelpIcon />
                        </PopoverTrigger>
                        <PopoverContent align="end" className="gap-2 p-3 text-xs leading-relaxed">
                            <div className="flex items-start gap-2"><DotIcon className="size-5 shrink-0" />{t('entries.memoryDot')}</div>
                            <div className="flex items-start gap-2"><CircleUserRoundIcon className="m-0.5 size-4 shrink-0" />{t('entries.userDot')}</div>
                            <Separator />
                            <p className="text-muted-foreground">{t('entries.orbit')}</p>
                        </PopoverContent>
                    </Popover>
                </div>
            </div>
            <div ref={stage} className="relative min-h-0 flex-1">
                <div className="absolute inset-x-0 top-0 overflow-hidden" style={{ bottom: frame.side ? 0 : 72 }}>
                    <canvas ref={canvas} tabIndex={0} aria-label={t('entries.globeView')} onKeyDown={navigate}
                        className="absolute inset-0 size-full touch-none cursor-grab outline-offset-[-2px] active:cursor-grabbing"
                        style={{ cursor: hint ? 'pointer' : undefined }}
                        onPointerDown={start} onPointerMove={move} onPointerUp={end}
                        onLostPointerCapture={event => { pointers.delete(event.pointerId) }}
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
                <ReplayArc frame={frame} compact={compact} count={count} total={nodes.length} timestamp={nodes[count - 1]!.createdAt}
                    playing={playing} onSeek={onSeek} onPlay={onPlay} />
            </div>
        </>
    )
}

function placePreview({ x, y, radius }: Hit, canvas: HTMLCanvasElement, camera: Camera): React.CSSProperties {
    const gap = radius + 14
    const { clientWidth: width, clientHeight: height } = canvas
    const margin = width / 2 + camera.x - globeRadius(canvas, camera.zoom)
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
