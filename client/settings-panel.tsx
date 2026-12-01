import * as React from 'react'
import { createPortal } from 'react-dom'
import { Alert, Button, Skeleton } from '@chatluna/ui-kit'
import { toast, useAction, useLive, useLocale, useTranslate } from '@chatluna/ui-client/client'
import { deepEqual, SchemaForm, useFormValidation } from '@chatluna/ui-schema-form/client'
import type { PluginDocument, RuntimeActions, RuntimeStates } from '@chatluna/runtime-ui'
import { PageOutline } from './page-outline.tsx'

declare module '@chatluna/ui-client/client' {
    interface States extends RuntimeStates {}
    interface Actions extends RuntimeActions {}
}

export function SettingsPanel({ actions }: { actions: HTMLDivElement | null }) {
    const t = useTranslate('livingmemory')
    const entry = useLive('livingmemory.settingsEntry')
    if (entry.error) return <Alert variant="destructive">{entry.error}</Alert>
    if (!entry.data) {
        if (entry.status === 'ready') return <Alert>{t('settings.noEntry')}</Alert>
        return <Skeleton className="h-32 w-full" />
    }
    return <InstanceSettings key={entry.data.id} id={entry.data.id} actions={actions} />
}

function InstanceSettings({ id, actions }: { id: string; actions: HTMLDivElement | null }) {
    const t = useTranslate('livingmemory')
    const locale = useLocale()
    const runtime = useLive('plugins.runtime', { id, locale: locale.active.startsWith('zh') ? 'zh' : 'en' })
    const document = useLive('plugins.document', { id })
    const validation = useFormValidation()
    const [draft, setDraft] = React.useState<{ base: PluginDocument; values: PluginDocument['values'] }>()
    const [headings, setHeadings] = React.useState<HTMLHeadingElement[]>([])
    const schema = runtime.data?.schema
    const readHeadings = React.useCallback((form: HTMLFieldSetElement | null) => {
        if (form) setHeadings(Array.from(form.querySelectorAll<HTMLHeadingElement>('[data-schema-group] > h3')))
    }, [schema, locale.active])

    function discard() {
        setDraft(undefined)
        validation.reset()
    }

    const save = useAction('plugins.save', {
        onSuccess: () => {
            discard()
            toast.success(t('settings.saved'))
        }
    })
    const error = runtime.error || document.error || runtime.data?.error
    if (error) return <Alert variant="destructive">{error}</Alert>
    if (!runtime.data || !document.data) return <Skeleton className="h-32 w-full" />
    if (!schema) return <Alert variant="destructive">{t('settings.noSchema')}</Alert>

    // 修改期间保留打开表单时的版本，避免覆盖其他入口随后保存的配置。
    const base = draft?.base ?? document.data
    function change(values: PluginDocument['values']) {
        setDraft(deepEqual(values, base.values) ? undefined : { base, values })
    }
    function submit() {
        if (draft && validation.attempt()) void save({ id, config: draft.values, revision: draft.base.revision })
    }

    return (
        <section className="@container w-full">
            {actions && createPortal(<>
                <Button size="sm" variant="outline" disabled={!draft || save.pending} onClick={discard}>{t('settings.discard')}</Button>
                <Button size="sm" disabled={!draft || save.pending || save.offline} onClick={submit}>{t('settings.save')}</Button>
            </>, actions)}
            <div className="mx-auto grid max-w-5xl gap-y-6 pb-10 @3xl:grid-cols-[minmax(0,1fr)_11rem] @3xl:gap-x-12">
                <PageOutline items={headings.map(heading => ({ label: heading.textContent, target: () => heading }))} />
                <fieldset ref={readHeadings} disabled={save.pending} className="livingmemory-settings-form min-w-0 @3xl:col-start-1 @3xl:row-start-1">
                    <SchemaForm schema={schema} formId={`plugin:${id}`} initial={base.values}
                        value={draft?.values ?? base.values} credentials={base.credentials} validation={validation} onChange={change} />
                </fieldset>
            </div>
        </section>
    )
}
