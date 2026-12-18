import { MemoryInputError } from './errors.ts'
import { createHash } from 'node:crypto'

const collapseWhitespace = (value: string) => value.replace(/\s+/gu, ' ').trim()

export const normalizeSpeakerLabel = collapseWhitespace

export const normalizeSpeakerAliasKey = (speakerLabel: string) => {
    return collapseWhitespace(speakerLabel).toLowerCase()
}

export const createSpeakerKey = (platform: string, speakerId: string) => {
    return createHash('sha256')
        .update(`${platform.trim()}\u0000${speakerId.trim()}`)
        .digest('hex')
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

export const resolveSpeakerKeysByLabels = (
    speakerLabels: readonly string[],
    speakers: readonly {
        speakerKey: string
        speakerLabel: string
        speakerAliases?: string[]
    }[]
) => {
    return normalizeSpeakerKeys(speakerLabels.map(label => {
        const key = normalizeSpeakerAliasKey(label)
        let matches = speakers.filter(speaker => normalizeSpeakerAliasKey(speaker.speakerLabel) === key)
        if (!matches.length) {
            matches = speakers.filter(speaker =>
                speaker.speakerAliases?.some(alias => normalizeSpeakerAliasKey(alias) === key)
            )
        }
        const keys = new Set(matches.map(speaker => speaker.speakerKey))
        if (!keys.size) throw new MemoryInputError(`unknown speaker label: ${label}`)
        if (keys.size > 1) throw new MemoryInputError(`ambiguous speaker label: ${label}`)
        return matches[0]!.speakerKey
    }))
}
