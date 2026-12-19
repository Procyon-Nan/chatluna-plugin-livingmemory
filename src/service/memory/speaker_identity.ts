import type { MemoryScope, MemorySpeaker } from '../../contracts/memory.ts'
import { MemoryInputError } from './errors.ts'
import { createHash } from 'node:crypto'

export const createSpeakerKey = (platform: string, speakerId: string) => {
    return createHash('sha256')
        .update(`${platform.trim()}\u0000${speakerId.trim()}`)
        .digest('hex')
}

export function resolveScopeSpeakerKeys(scope: MemoryScope) {
    return scope.platform && scope.userId ? [createSpeakerKey(scope.platform, scope.userId)] : []
}

export function speakerRef({ platform, speakerId }: Pick<MemorySpeaker, 'platform' | 'speakerId'>) {
    return `${platform}:${speakerId}`
}

export const normalizeSpeakerKeys = (
    speakerKeys: readonly string[] | null | undefined
) => {
    return [
        ...new Set(
            (speakerKeys ?? [])
                .map((key) => key.trim())
                .filter((key) => key.length > 0)
        )
    ].sort()
}

export function resolveSpeakerKeysByLabels(
    labels: readonly string[],
    speakers: readonly MemorySpeaker[],
    platform?: string
) {
    return normalizeSpeakerKeys(labels.map(label => {
        const ref = label.trim()
        const exact = speakers.find(speaker => speakerRef(speaker) === ref)
        if (exact) return exact.speakerKey
        if (platform && ref.includes('#')) {
            const id = ref.slice(ref.lastIndexOf('#') + 1)
            const current = speakers.find(speaker => speaker.platform === platform && speaker.speakerId === id)
            if (current) return current.speakerKey
        }
        throw new MemoryInputError(`unknown speaker label: ${label}`)
    }))
}
