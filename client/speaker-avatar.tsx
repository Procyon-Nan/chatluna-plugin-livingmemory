import { findDirectoryEntity } from '@chatluna/platform-ui/client/entity-directory'
import { useLive } from '@chatluna/ui-client/client'
import { skipToken, useQuery } from '@tanstack/react-query'
import { Avatar, AvatarFallback, AvatarImage } from '@chatluna/ui-kit'
import type { LivingMemorySpeakerView } from '../src/contracts/webui.ts'

// OneBot 的设备联系人没有用户头像，与 ChatLuna 的联系人目录保持一致。
const deviceIds = new Set(['2113929217', '2113929218', '2113929219'])

function DirectoryImage({ platform, speakerId }: Pick<LivingMemorySpeakerView, 'platform' | 'speakerId'>) {
    const selfId = useLive('adapters.bots').data?.bots.find(bot => bot.platform === platform)?.selfId
    const { data } = useQuery({
        queryKey: ['directory', 'entity', 'user', platform, selfId, speakerId],
        queryFn: selfId
            ? ({ signal }) => findDirectoryEntity({ kind: 'user', platform, selfId, id: speakerId }, signal)
            : skipToken,
        staleTime: 60_000
    })
    return data?.avatar && <AvatarImage src={data.avatar} alt="" referrerPolicy="no-referrer" />
}

export function SpeakerAvatar({ speaker }: { speaker: LivingMemorySpeakerView }) {
    const { platform, speakerId } = speaker
    let image
    if (platform === 'onebot' && /^\d+$/.test(speakerId)) {
        if (!deviceIds.has(speakerId)) {
            const src = `https://q.qlogo.cn/headimg_dl?dst_uin=${speakerId}&spec=640`
            image = <AvatarImage src={src} alt="" referrerPolicy="no-referrer" />
        }
    } else {
        image = <DirectoryImage platform={platform} speakerId={speakerId} />
    }
    return <Avatar aria-hidden="true" style={{ width: 32, height: 32, overflow: 'hidden' }}>
        {image}
        <AvatarFallback>{Array.from(speaker.speakerLabel)[0]}</AvatarFallback>
    </Avatar>
}
