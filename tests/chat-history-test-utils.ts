import type { ObservedMessage } from '@chatluna/chat-observer'
import type { RouteIdentity } from '@chatluna/satori'

export function historyMessage(id: number, text: string, overrides: Partial<ObservedMessage> = {}): ObservedMessage {
    const { routeId = 'route', platformMessageId = 'm-' + id } = overrides
    return {
        id: `${routeId}:${platformMessageId}` as ObservedMessage['id'], platformMessageId, routeId, cid: 'onebot:c',
        time: 1_000 + id, self: false, backfilled: false, userId: 'user-1', name: '用户A',
        content: [{ type: 'text', text }], ...overrides
    }
}

export class FrameworkHistoryFixture {
    constructor(readonly conversationKey = 'conv-1') {}

    readonly messages: ObservedMessage[] = []
    private readonly channel: { routeId: string; identity: RouteIdentity } = {
        routeId: 'route',
        identity: { platform: 'onebot', selfId: 'bot-1', isDirect: false, guildId: 'guild-1', channelId: 'c', userId: 'user-1' }
    }
    channelOf(key: string) {
        if (key === this.conversationKey) return this.channel
    }
    recent(key: string, { limit }: { limit: number }) {
        return key === this.conversationKey ? this.messages.slice(-limit) : []
    }
}
