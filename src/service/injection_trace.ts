import type { SnapshotScope } from '../contracts/memory.ts'
import type { AgentDispatchEvent } from '@chatluna/agent'
import type { ConversationsService, RunAnchor } from '@chatluna/conversations'
import { contentText, type ChatMessage } from '@chatluna/message'

export interface InjectionSection {
    label: string
    text: string
}

/** 随 Bot 回合保存，直到回合结束才向会话轨迹写入一条记录。 */
export class InjectionTrace {
    prepared?: { notice: ChatMessage; sections: InjectionSection[] }
    private readonly ranges: { first: number; last: number; text: string }[] = []

    onDispatch(event: AgentDispatchEvent) {
        const text = this.dispatchedText(event)
        const previous = this.ranges.at(-1)
        if (previous?.text === text) {
            previous.last++
            return
        }
        const first = (previous?.last ?? 0) + 1
        this.ranges.push({ first, last: first, text })
    }

    finish(conversations: ConversationsService, anchor: RunAnchor, snapshotScope: SnapshotScope | undefined) {
        if (!this.ranges.length) return
        const sections = this.ranges.map(({ first, last, text }) => {
            const range = first === last ? first : `${first}–${last}`
            return `第 ${range} 次请求\n${text || '无'}`
        })
        if (snapshotScope) {
            sections.unshift(snapshotScope.conversationId === null ? '预设共享快照' : '会话独立快照')
        }
        const summary = sections.join('\n\n')
        return conversations.record(anchor, { title: '记忆注入' }).end({ status: 'ok', summary })
    }

    private dispatchedText({ request, params }: AgentDispatchEvent) {
        if (!this.prepared) return ''
        const { notice, sections } = this.prepared
        const identified = params.messages.findLast(message =>
            'id' in message ? message.id === notice.id : message.content === notice.content)
        // 部分适配只保留 role/content；框架按请求中的位置关联这类消息。
        const sent = identified ?? params.messages[request.messages.indexOf(notice)]
        if (!sent || sent.role !== notice.role || ('id' in sent && sent.id !== notice.id)) return ''
        const body = contentText(sent.content)
        const values = sections.map(({ text }) => body.includes(text) ? text : '')
        if (!values.some(Boolean)) return ''
        return values.map((text, index) => text || `${sections[index].label}：无`).join('\n\n')
    }
}
