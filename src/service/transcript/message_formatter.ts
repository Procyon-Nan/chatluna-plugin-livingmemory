import type { LivingMemoryTranscriptMessage, MemorySpeaker } from '../../contracts/memory.ts'
import type { ExtractionPayload } from '../../contracts/workflows.ts'
import { serializeLivingMemorySourceMessages } from './source_serializer.ts'
import { renderLivingMemoryTranscript } from './transcript_renderer.ts'

export function toExtractionPayload(messages: LivingMemoryTranscriptMessage[]): ExtractionPayload {
    const speakers = new Map<string, MemorySpeaker>()
    for (const { identity, speakerKey, speakerLabel } of messages) {
        if (identity && speakerKey) speakers.set(speakerKey, { ...identity, speakerKey, speakerLabel })
    }
    return {
        input: renderLivingMemoryTranscript(messages),
        sourceOriginMessages: serializeLivingMemorySourceMessages(messages),
        speakers: [...speakers.values()]
    }
}
