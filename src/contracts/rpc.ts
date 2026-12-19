import type {
    MemoryEntryRecord,
    MemoryEntryStatus,
    MemoryEntryType,
    PresetSpeakerRecord
} from './memory.ts'

export interface PageRequest {
    page?: number
    pageSize?: number
}

export interface MemoryListFilter {
    presetId: string
    type?: MemoryEntryRecord['type']
    status?: MemoryEntryStatus | 'all'
    keyword?: string
    speakerKey?: string
}

export interface MemoryListQuery extends MemoryListFilter, PageRequest {}

export interface UserProfileListQuery extends PageRequest {
    presetId: string
    keyword?: string
}

export type UserProfileListItem = Pick<PresetSpeakerRecord, 'speakerKey' | 'speakerLabel' | 'platform' | 'speakerId' | 'speakerAliases' | 'updatedAt'> & {
    id: string | null
    content: string
}

export interface PageResult<T> {
    items: T[]
    page: number
    pageSize: number
    total: number
}

export type MemoryFacetStatus = MemoryEntryStatus | 'all'

export interface MemoryListFacets {
    statuses: Record<MemoryFacetStatus, number>
    types: Record<MemoryFacetStatus, Record<MemoryEntryType, number>>
}

export interface MemoryListResult extends PageResult<MemoryEntryRecord> {
    facets: MemoryListFacets
}
