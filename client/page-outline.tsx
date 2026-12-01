import { useTranslate } from '@chatluna/ui-client/client'

export function PageOutline({ items }: { items: { label: string; target(): HTMLElement | null }[] }) {
    const t = useTranslate('livingmemory')
    if (!items.length) return null
    return (
        <nav aria-label={t('common.contents')} className="border-l border-border pl-4 @3xl:sticky @3xl:top-4 @3xl:col-start-2 @3xl:row-start-1 @3xl:row-span-full @3xl:self-start">
            <p className="mb-2 text-sm font-semibold">{t('common.contents')}</p>
            <ul className="flex flex-wrap gap-x-4 @3xl:flex-col">
                {items.map(({ label, target }) => (
                    <li key={label}>
                        <button type="button" className="py-1 text-left text-sm text-muted-foreground hover:text-foreground hover:underline"
                            onClick={() => {
                                const heading = target()
                                if (!heading) return
                                heading.tabIndex = -1
                                heading.focus({ preventScroll: true })
                                heading.scrollIntoView({ block: 'start' })
                            }}>{label}</button>
                    </li>
                ))}
            </ul>
        </nav>
    )
}
