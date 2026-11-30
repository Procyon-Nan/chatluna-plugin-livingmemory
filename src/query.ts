import { memoryEntryTypes } from './contracts/memory.ts'
import type {
    MemoryEntryRecord,
    MemoryEntryStatus,
    MemoryEntryType,
    MemoryJobRecord,
    MemorySnapshotRecord
} from './contracts/memory.ts'
import type {
    JobListQuery,
    MemoryListFacets,
    PageResult,
    SnapshotListQuery,
    UserProfileListItem,
    UserProfileListQuery
} from './contracts/rpc.ts'

export const clampPage = (value?: number) => {
    return value != null && value > 0 ? Math.floor(value) : 1
}

const createEmptyMemoryTypeCounts = (): Record<MemoryEntryType, number> => {
    return Object.fromEntries(
        memoryEntryTypes.map((type) => [type, 0])
    ) as Record<MemoryEntryType, number>
}

export const createMemoryListFacets = (
    groups: Array<Pick<MemoryEntryRecord, 'type' | 'status'> & { count: number }>
): MemoryListFacets => {
    const statuses = {
        active: 0,
        archived: 0,
        all: 0
    } satisfies Record<MemoryEntryStatus | 'all', number>
    const types = {
        active: createEmptyMemoryTypeCounts(),
        archived: createEmptyMemoryTypeCounts(),
        all: createEmptyMemoryTypeCounts()
    } satisfies MemoryListFacets['types']

    for (const { status, type, count } of groups) {
        statuses[status] += count
        statuses.all += count
        types[status][type] += count
        types.all[type] += count
    }

    return { statuses, types }
}

export const clampPageSize = (value?: number) => {
    if (value == null || value <= 0) {
        return 20
    }

    return Math.min(100, Math.floor(value))
}

const paginate = <T>(
    items: T[],
    page?: number,
    pageSize?: number
): PageResult<T> => {
    const normalizedPage = clampPage(page)
    const normalizedPageSize = clampPageSize(pageSize)
    const start = (normalizedPage - 1) * normalizedPageSize

    return {
        items: items.slice(start, start + normalizedPageSize),
        page: normalizedPage,
        pageSize: normalizedPageSize,
        total: items.length
    }
}

export const filterSnapshotList = (
    items: MemorySnapshotRecord[],
    query: SnapshotListQuery
): PageResult<MemorySnapshotRecord> => {
    const filtered = items.filter(
        (item) =>
            query.conversationId == null ||
            item.conversationId === query.conversationId
    )

    const sorted = filtered.sort(
        (left, right) => +right.createdAt - +left.createdAt
    )
    return paginate(sorted, query.page, query.pageSize)
}

export const filterJobList = (
    items: MemoryJobRecord[],
    query: JobListQuery
): PageResult<MemoryJobRecord> => {
    const filtered = items.filter(
        (item) =>
            (query.kind == null || item.kind === query.kind) &&
            (query.status == null || item.status === query.status)
    )

    const sorted = filtered.sort(
        (left, right) => +right.createdAt - +left.createdAt
    )
    return paginate(sorted, query.page, query.pageSize)
}

export const filterUserProfileList = (
    items: UserProfileListItem[],
    query: UserProfileListQuery
): PageResult<UserProfileListItem> => {
    const keyword = query.keyword?.trim().toLowerCase()
    const matches = keyword ? items.filter(profile =>
        profile.speakerLabel.toLowerCase().includes(keyword) || profile.speakerId?.toLowerCase().includes(keyword)
    ) : items
    const sorted = matches.toSorted((left, right) =>
        +right.updatedAt - +left.updatedAt || left.speakerLabel.localeCompare(right.speakerLabel)
    )

    return paginate(sorted, query.page, query.pageSize)
}
