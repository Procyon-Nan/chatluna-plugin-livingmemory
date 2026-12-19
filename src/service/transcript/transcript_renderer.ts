import { speakerRef } from '../memory/speaker_identity.ts'
import type { LivingMemoryTranscriptMessage } from '../../contracts/memory.ts'
import { formatLivingMemoryMessageTime } from './transcript_message.ts'

export const renderLivingMemoryTranscriptLines = (
    message: LivingMemoryTranscriptMessage,
    label = message.speakerLabel
) => {
    const time = formatLivingMemoryMessageTime(message.createdAt)
    return message.contentLines.map((line, index) =>
        index === 0 ? `[${time}] ${label}：${line}` : line
    )
}

export const renderLivingMemoryTranscript = (
    messages: LivingMemoryTranscriptMessage[]
) => {
    return messages.flatMap(message => {
        if (!message.identity) return renderLivingMemoryTranscriptLines(message)
        const speakerLabel = `${message.speakerLabel} (${speakerRef(message.identity)})`
        return renderLivingMemoryTranscriptLines(message, speakerLabel)
    }).join('\n')
}
