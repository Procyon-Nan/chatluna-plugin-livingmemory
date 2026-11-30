/** 追踪按预设运行的后台任务。清空预设时先取消并等待读写收尾，再删除数据。 */
export class PresetTasks {
    private readonly groups = new Map<string, {
        controller: AbortController
        tasks: Set<Promise<unknown>>
    }>()
    private stopped?: Error

    private group(presetId: string) {
        let group = this.groups.get(presetId)
        if (!group) {
            group = { controller: new AbortController(), tasks: new Set() }
            this.groups.set(presetId, group)
        }
        return group
    }

    blocked(presetId: string) {
        return !!this.stopped || this.groups.get(presetId)?.controller.signal.aborted === true
    }

    assertAvailable(presetId: string) {
        if (this.stopped) throw this.stopped
        this.groups.get(presetId)?.controller.signal.throwIfAborted()
    }

    run<T>(presetId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
        this.assertAvailable(presetId)
        const group = this.group(presetId)
        const { signal } = group.controller
        const task = work(signal).finally(() => {
            group.tasks.delete(task)
            if (!signal.aborted && !group.tasks.size) this.groups.delete(presetId)
        })
        group.tasks.add(task)
        return task
    }

    static async clear(presetId: string, owners: PresetTasks[], remove: () => Promise<void>) {
        for (const owner of owners) owner.assertAvailable(presetId)
        const groups = owners.map(owner => owner.group(presetId))
        const pending = groups.flatMap(group => [...group.tasks])
        for (const group of groups) group.controller.abort(new Error('预设数据正在清空。'))
        const cleared = Promise.allSettled(pending).then(remove)
        for (const group of groups) group.tasks.add(cleared)
        try {
            await cleared
        } finally {
            for (const owner of owners) owner.groups.delete(presetId)
        }
    }

    async stop(reason: string) {
        this.stopped = new Error(reason)
        const pending: Promise<unknown>[] = []
        for (const { controller, tasks } of this.groups.values()) {
            controller.abort(this.stopped)
            pending.push(...tasks)
        }
        await Promise.allSettled(pending)
    }
}
