import * as React from 'react'
import { useTranslate } from '@chatluna/ui-client/client'
import { Button } from '@chatluna/ui-kit'
import { PauseIcon, PlayIcon } from 'lucide-react'

interface ArcProps {
    stage: React.RefObject<HTMLDivElement | null>
    frame: { radius: number; width: number; height: number; side: boolean }
    reduced: boolean
    total: number
    count: number
    timestamp: number
    playing: boolean
    onSeek(value: number): void
    onPlay(): void
}

function useWheelReplay({ stage, total, count, onSeek, reduced }: ArcProps, dragging: boolean) {
    const [cursor, setCursor] = React.useState<number>()
    const current = React.useEffectEvent(() => count)
    const seek = React.useEffectEvent(onSeek)

    React.useLayoutEffect(() => {
        const el = stage.current!
        let target: number | undefined
        let frame = 0
        let value: number
        let last: number

        function stop() {
            cancelAnimationFrame(frame)
            frame = 0
            target = undefined
            setCursor(undefined)
        }

        function animate(now: number) {
            const to = Math.round(target!)
            const remaining = (to - value) * Math.exp(-Math.max(0, now - last) / 50)
            last = now
            if (Math.abs(remaining) < Math.max(0.03, total / 2000)) {
                frame = 0
                setCursor(undefined)
                seek(to)
                return
            }
            value = to - remaining
            setCursor(value)
            const next = Math.round(value)
            if (next !== current()) seek(next)
            frame = requestAnimationFrame(animate)
        }

        function wheel(event: WheelEvent) {
            const { deltaMode, deltaY } = event
            if (event.ctrlKey || !deltaY) return
            event.preventDefault()
            if (dragging) return

            // 每格约走时间轴的 5%。连续滚动累加目标，反向时从当前指针位置接手。
            let ticks = deltaY
            if (deltaMode === WheelEvent.DOM_DELTA_PIXEL) ticks /= 100
            if (deltaMode === WheelEvent.DOM_DELTA_LINE) ticks /= 3
            const distance = ticks * Math.max(1, (total - 1) / 20)
            if (!frame) value = current()
            let base = target ?? value
            if (frame && (base - value) * distance > 0) base = value
            target = Math.max(1, Math.min(total, base - distance))
            if (frame) return

            const end = Math.round(target)
            if (reduced || end === value) return seek(end)
            seek(value)
            last = performance.now()
            frame = requestAnimationFrame(animate)
        }

        el.addEventListener('wheel', wheel, { passive: false })
        el.addEventListener('pointerdown', stop, true)
        el.addEventListener('keydown', stop, true)
        return () => {
            stop()
            el.removeEventListener('wheel', wheel)
            el.removeEventListener('pointerdown', stop, true)
            el.removeEventListener('keydown', stop, true)
        }
    }, [stage, total, reduced, dragging])

    return cursor ?? count
}

const degree = Math.PI / 180

export function ReplayArc(props: ArcProps) {
    const { frame, count, total, timestamp, playing, onSeek, onPlay } = props
    const t = useTranslate('livingmemory')
    const [dragging, setDragging] = React.useState(false)
    const [focused, setFocused] = React.useState(false)
    const position = useWheelReplay(props, dragging)
    const { width, height, side } = frame

    // 以向下为零度，右侧布局整体逆时针旋转 90°。
    const length = side ? height : width
    const radius = frame.radius + (side ? 58 : 42)
    const half = Math.asin(Math.min(Math.sin(52 * degree), (length / 2 - 26) / radius))
    const cx = width / 2
    const cy = height / 2
    const start = -half + 41 / radius
    const span = half - start
    const progress = (position - 1) / (total - 1)
    const ticks = 10 * Math.max(3, Math.round(radius * span / 72))
    const polar = (a: number) => `${radius * Math.sin(a)} ${radius * Math.cos(a)}`
    const path = `M ${polar(start)} A ${radius} ${radius} 0 0 0 ${polar(half)}`
    const rotate = (value: number) => `rotate(${-(start + span * value) / degree})`
    const buttonAngle = -half + (side ? Math.PI / 2 : 0)
    const pointer = start + span * progress
    const date = new Date(timestamp)
    const label = t(playing ? 'entries.pause' : 'entries.play')

    function seek(event: React.PointerEvent<SVGPathElement>) {
        const rect = event.currentTarget.ownerSVGElement!.getBoundingClientRect()
        const dx = event.clientX - rect.left - cx
        const dy = event.clientY - rect.top - cy
        const angle = side ? Math.atan2(-dy, dx) : Math.atan2(dx, dy)
        const fraction = Math.max(0, Math.min(1, (angle - start) / span))
        onSeek(1 + Math.round(fraction * (total - 1)))
    }

    return (
        <div className="pointer-events-none absolute inset-0 text-foreground">
            <input type="range" className="sr-only" aria-label={t('entries.replay')} min={1} max={total} value={count}
                aria-valuetext={`${date.toLocaleDateString()}, ${count} / ${total}`}
                onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
                onChange={event => onSeek(event.target.valueAsNumber)} />
            <svg aria-hidden="true" className="size-full overflow-visible" stroke="currentColor" fill="none">
                <g transform={`translate(${cx} ${cy}) rotate(${side ? -90 : 0})`}>
                    <path d={`M ${polar(-half + 21 / radius)} A ${radius} ${radius} 0 0 0 ${polar(start)}`} opacity=".52" />
                    <circle transform={`rotate(${(half - 31 / radius) / degree})`} cy={radius} r="2" fill="currentColor" />
                    <path d={path} opacity="0.2" />
                    <path d={path} pathLength={1} strokeDasharray={`${progress} 1`} opacity="0.56" />
                    {Array.from({ length: ticks + 1 }, (_, i) => {
                        const major = i % 5 === 0
                        const brightness = major ? 0.76 : 0.44
                        return <line key={i} transform={rotate(i / ticks)} y1={radius - (major ? 13 : 8)} y2={radius - 5}
                            strokeLinecap="round" opacity={i / ticks > progress ? 0.22 : brightness} />
                    })}
                    <g transform={rotate(progress)}>
                        <circle cy={radius} r={dragging || focused ? 9 : 6} className="fill-background" />
                        <circle cy={radius} r="2.7" fill="currentColor" stroke="none" />
                    </g>
                    <path d={path} stroke="transparent" strokeWidth={36} strokeLinecap="round"
                        pointerEvents="stroke" className="cursor-pointer touch-none active:cursor-grabbing"
                        onPointerDown={event => {
                            if (!event.isPrimary || event.button !== 0) return
                            event.currentTarget.setPointerCapture(event.pointerId)
                            setDragging(true)
                            seek(event)
                        }}
                        onPointerMove={event => {
                            if (event.currentTarget.hasPointerCapture(event.pointerId)) seek(event)
                        }}
                        onLostPointerCapture={() => setDragging(false)} />
                </g>
            </svg>
            <Button variant="ghost" size="icon" aria-label={label} title={label} onClick={onPlay}
                style={{ left: cx + radius * Math.sin(buttonAngle), top: cy + radius * Math.cos(buttonAngle) }}
                className="pointer-events-auto absolute size-11 -translate-x-1/2 -translate-y-1/2 rounded-full bg-background">
                <svg aria-hidden="true" viewBox="-24 -24 48 48" className="absolute size-12" fill="none" stroke="currentColor">
                    <circle r="16" opacity=".52" />
                    <circle r="21" strokeDasharray="1 5.6" strokeLinecap="round" opacity=".38" />
                    <g transform={`rotate(${-buttonAngle / degree})`}>
                        <path d="M -13 -16 A 21 21 0 1 1 -13 16" opacity=".75" />
                        <path d="M 16 0 H 21" />
                    </g>
                </svg>
                {playing ? <PauseIcon className="size-3.5 fill-current" /> : <PlayIcon className="ml-0.5 size-3.5 fill-current" />}
            </Button>
            <div className="absolute flex items-center whitespace-nowrap tabular-nums"
                style={side ? { left: cx + radius * Math.cos(pointer) + 15, top: cy - radius * Math.sin(pointer), translate: '0 -50%' }
                    : { left: cx, top: cy + radius + 12, translate: '-50% 0' }}>
                {side && <span className="mr-3 h-px w-5 bg-current opacity-60" />}
                <div className={side ? 'relative' : 'relative flex items-baseline gap-2'}>
                    <div className="text-[10px] tracking-[0.2em] text-muted-foreground">{date.getFullYear()}</div>
                    <div className="text-base font-medium leading-none tracking-wide">
                        {String(date.getMonth() + 1).padStart(2, '0')} · {String(date.getDate()).padStart(2, '0')}
                    </div>
                    {(count < total || dragging || focused) && <div className="absolute mt-0.5 text-[10px] text-muted-foreground"
                        style={side ? { top: '100%' } : { left: 'calc(100% + 10px)' }}>{count} / {total}</div>}
                </div>
            </div>
        </div>
    )
}
