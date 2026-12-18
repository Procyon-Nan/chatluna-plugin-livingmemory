import type { LivingMemoryTranscriptMessage, MemorySpeaker, SpeakerAccount } from '../../contracts/memory.ts'
import type { ExtractionPayload } from '../../contracts/workflows.ts'
import type { LivingMemoryUserProfileRepository } from '../persistence/user_profiles.ts'
import { accountKey, boundAccounts } from '../persistence/identity.ts'
import { serializeLivingMemorySourceMessages } from './source_serializer.ts'
import { renderLivingMemoryTranscript } from './transcript_renderer.ts'

export class LivingMemoryMessageFormatter {
    constructor(private readonly roster: Pick<LivingMemoryUserProfileRepository, 'byAccount' | 'bindings'>) {}

    private async participants(messages: LivingMemoryTranscriptMessage[], presetId: string) {
        const people = await this.roster.byAccount(presetId)
        const accounts = new Map<string, SpeakerAccount>()
        for (const { speakerKey, identity } of messages) {
            if (!speakerKey || !identity) continue
            accounts.set(speakerKey, identity)
        }
        const names = new Map<string, string>()
        const speakers = new Map<string, MemorySpeaker>()
        for (const [key, account] of accounts) {
            const code = 'U' + (speakers.size + 1)
            speakers.set(key, { ...account, speakerKey: key, speakerLabel: code })
            if (names.has(key)) continue
            const person = people.get(key)
            if (person) {
                names.set(key, person.speakerLabel)
                continue
            }
            // 首次建档前，同批出现的绑定账号也使用同一个名称。
            const members = boundAccounts(this.roster.bindings, account) ?? [account]
            const primary = accountKey(members[0])
            const name = people.get(primary)?.speakerLabel ?? accounts.get(primary)?.nickname ?? account.nickname
            for (const member of members) names.set(accountKey(member), name)
        }
        return { names, speakers }
    }

    async renderRecall(messages: LivingMemoryTranscriptMessage[], presetId: string) {
        const { names } = await this.participants(messages, presetId)
        return renderLivingMemoryTranscript(messages.map(message => {
            if (!message.speakerKey) return message
            const name = names.get(message.speakerKey)!
            if (message.speakerLabel === name) return message
            return { ...message, speakerLabel: name + '（当前称呼：' + message.speakerLabel + '）' }
        }))
    }

    async toExtractionPayload(messages: LivingMemoryTranscriptMessage[], presetId: string): Promise<ExtractionPayload> {
        const { names, speakers } = await this.participants(messages, presetId)
        const transcript = messages.map(message => {
            const { speakerKey, speakerLabel } = message
            if (!speakerKey) return message
            const code = speakers.get(speakerKey)!.speakerLabel
            const name = names.get(speakerKey)!
            const alias = name === speakerLabel ? '' : '，当前称呼：' + speakerLabel
            return { ...message, speakerLabel: code + '（统一名称：' + name + alias + '）' }
        })
        return {
            input: renderLivingMemoryTranscript(transcript),
            sourceOriginMessages: serializeLivingMemorySourceMessages(messages),
            speakers: [...speakers.values()]
        }
    }
}
