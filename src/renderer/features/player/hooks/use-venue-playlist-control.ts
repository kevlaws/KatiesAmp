import type { VenueCommand, VenuePlayback, VenuePoll } from '/@/shared/types/venue-control';

import { useEffect } from 'react';

import { api } from '/@/renderer/api';
import { switchVenuePlaylist } from '/@/renderer/features/player/audio-player/utils/venue-switch-fade';
import { useAuthStore } from '/@/renderer/store/auth.store';
import {
    prepareVenueQueue,
    replaceAfterCurrentTrack,
    usePlayerStoreBase,
} from '/@/renderer/store/player.store';
import { useSettingsStore } from '/@/renderer/store/settings.store';
import { subscribePlayerProgress, useTimestampStoreBase } from '/@/renderer/store/timestamp.store';
import { ServerType } from '/@/shared/types/domain-types';
import { Play, PlayerType } from '/@/shared/types/types';

export function useVenuePlaylistControl(
    enabled: boolean,
    serverId?: null | string,
    userId?: null | string,
) {
    useEffect(() => {
        if (!enabled || !serverId || !userId || !window.api?.venueControl) return;
        const { currentServer, deviceId } = useAuthStore.getState();
        if (currentServer?.type !== ServerType.JELLYFIN) return;
        const controller = new AbortController();
        const { signal } = controller;
        let timer: ReturnType<typeof setTimeout>;
        let receipt: VenuePoll['receipt'];
        const active = () =>
            !signal.aborted &&
            useAuthStore.getState().currentServer?.id === serverId &&
            useAuthStore.getState().currentServer?.userId === userId;

        async function apply(
            command: VenueCommand,
            deadline: number,
        ): Promise<NonNullable<VenuePoll['receipt']>['status']> {
            const apiClientProps = { serverId: serverId!, signal };
            const query = { id: command.target };
            const songs =
                command.kind === 'playlist'
                    ? (await api.controller.getPlaylistSongList({ apiClientProps, query }))?.items
                    : (await api.controller.getAlbumDetail({ apiClientProps, query }))?.songs;
            let checkedState = usePlayerStoreBase.getState();
            const shuffle = checkedState.player.shuffle;
            let track = checkedState.getCurrentSong()?._uniqueId ?? '';
            const isCurrent = () => {
                const state = usePlayerStoreBase.getState();
                // Reading the current song walks the queue. Only repeat it when the store changes.
                if (state !== checkedState) {
                    checkedState = state;
                    track = state.getCurrentSong()?._uniqueId ?? '';
                }
                return (
                    active() &&
                    state.player.shuffle === shuffle &&
                    track === command.track &&
                    state.player.status === command.playback
                );
            };
            if (!songs?.length || !isCurrent() || performance.now() >= deadline) return 'failed';
            const items = songs.map((song) =>
                command.kind === 'playlist'
                    ? {
                          ...song,
                          _contextPlaylistId: command.target,
                          _contextPlaylistName: command.name,
                      }
                    : { ...song, _contextAlbumName: command.name },
            );
            if (command.timing === 'after')
                return replaceAfterCurrentTrack(items, command.track) ? 'queued' : 'failed';
            const state = usePlayerStoreBase.getState();
            if (command.playback === 'playing') {
                const type = useSettingsStore.getState().playback.type;
                if (type === PlayerType.WEB) {
                    return switchVenuePlaylist({
                        ...prepareVenueQueue(items),
                        deadline,
                        isCurrent,
                    });
                }
                if (type !== PlayerType.LOCAL) return 'failed';
            }
            state.addToQueueByType(items, Play.NOW);
            const started = state.getCurrentSong()?._uniqueId;
            return new Promise((resolve) => {
                const finish = (result: 'playing' | 'unconfirmed') => {
                    clearTimeout(timeout);
                    unsubscribe();
                    signal.removeEventListener('abort', cancel);
                    resolve(result);
                };
                const cancel = () => finish('unconfirmed');
                const unsubscribe = subscribePlayerProgress((next, prev) => {
                    const actual = snapshot();
                    if (
                        actual.track === started &&
                        actual.playback === 'playing' &&
                        next.timestamp > prev.timestamp
                    )
                        finish('playing');
                });
                const timeout = setTimeout(
                    cancel,
                    Math.min(7000, Math.max(0, deadline - performance.now() - 500)),
                );
                signal.addEventListener('abort', cancel, { once: true });
            });
        }

        async function poll() {
            if (!active()) return;
            let delay = 3000;
            try {
                const start = performance.now();
                const response = await window.api.venueControl({
                    current: snapshot(),
                    deviceId,
                    receipt,
                    userId: userId!,
                });
                if (!response.enabled || !active()) return;
                receipt = undefined;
                if (response.command) {
                    const command = response.command;
                    const status = await apply(
                        command,
                        start + Math.min(15000, command.remainingMs),
                    ).catch(() => 'failed' as const);
                    receipt = { id: command.id, status };
                    delay = 0;
                }
            } catch {
                delay = 5000;
            }
            if (active()) timer = setTimeout(poll, delay);
        }
        void poll();
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [enabled, serverId, userId]);
}

function snapshot(): VenuePlayback {
    const state = usePlayerStoreBase.getState();
    const song = state.getCurrentSong();
    return {
        collection: song?._contextPlaylistName || song?._contextAlbumName || '',
        collectionId: song?._contextPlaylistId || song?.albumId || '',
        playback: state.player.status,
        position: useTimestampStoreBase.getState().timestamp,
        track: song?._uniqueId ?? '',
    };
}
