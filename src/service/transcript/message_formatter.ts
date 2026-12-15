import type { LivingMemoryTranscriptMessage, MemorySpeaker } from '../../contracts/memory.ts'
import type { ExtractionPayload } from '../../contracts/workflows.ts'
import { serializeLivingMemorySourceMessages } from './source_serializer.ts'
import { renderLivingMemoryTranscript } from './transcript_renderer.ts'

export class LivingMemoryMessageFormatter {
    toExtractionPayload(
        messages: LivingMemoryTranscriptMessage[]
    ): ExtractionPayload {
        const speakers = new Map<string, MemorySpeaker>()
        for (const { role, speakerKey, speakerLabel, identity } of messages) {
            if (role !== 'user' || !speakerKey || !identity) continue
            const previous = speakers.get(speakerKey)
            const aliases = previous?.speakerAliases ?? []
            if (previous && previous.speakerLabel !== speakerLabel && !aliases.includes(previous.speakerLabel)) {
                aliases.push(previous.speakerLabel)
            }
            speakers.set(speakerKey, { speakerKey, speakerLabel, ...identity,
                ...(aliases.length ? { speakerAliases: aliases } : {}) })
        }
        return {
            input: renderLivingMemoryTranscript(messages),
            sourceOriginMessages: serializeLivingMemorySourceMessages(messages),
            speakers: [...speakers.values()]
        }
    }
}
