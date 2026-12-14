import type { QueueSong } from '/@/shared/types/domain-types';
import type { FadeRecording } from '/@/shared/types/smart-fades';

import { useEffect, useState } from 'react';

import type { SongSource } from './use-stream-url';

import { useJellyfinFades } from './use-jellyfin-fades';

import { getServerById, useCurrentServer } from '/@/renderer/store/auth.store';

export function useCompanionFade(
    enabled: boolean,
    song: QueueSong | undefined,
    source: SongSource | undefined,
) {
    const url = source?.url;
    const current = useCurrentServer();
    const library = useJellyfinFades();
    const userId = current?.userId ?? undefined;
    const [entry, setEntry] = useState<{ key: string; record: FadeRecording | null }>();
    const key = JSON.stringify([
        song?._serverId,
        userId,
        library?.revision,
        song?._uniqueId,
        song?.size,
        song?.updatedAt,
        url,
    ]);
    useEffect(() => {
        if (!enabled || !song || !url || song._serverId !== current?.id) return;
        const serverUrl = getServerById(song._serverId)?.url;
        if (!serverUrl) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout>;
        const read = async () => {
            const rec = await window.api.offline
                .fadeRecording({
                    duration: song.duration,
                    id: song.id,
                    offline: url.startsWith('feishin-offline:'),
                    serverId: song._serverId,
                    serverUrl,
                    size: song.size,
                    userId,
                })
                .catch(() => null);
            if (cancelled) return;
            setEntry((old) =>
                old?.key === key &&
                old.record?.hash === rec?.hash &&
                old.record?.protectIntro === rec?.protectIntro
                    ? old
                    : { key, record: rec },
            );
            if (!library) timer = setTimeout(read, rec ? 10000 : 1500);
        };
        void read();
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [current?.id, enabled, key, library, song, url, userId]);
    return enabled && entry?.key === key ? entry.record : undefined;
}
