import type {
    VenueCommand,
    VenueControlCommand,
    VenuePlayback,
    VenuePoll,
    VenueReply,
} from '/@/shared/types/venue-control';

import { useEffect } from 'react';
import { create } from 'zustand';

import { api } from '/@/renderer/api';
import {
    getDownloadHealth,
    getDownloadIssues,
} from '/@/renderer/features/offline/utils/download-health';
import { switchVenuePlaylist } from '/@/renderer/features/player/audio-player/utils/venue-switch-fade';
import { useAuthStore } from '/@/renderer/store/auth.store';
import {
    fadeVenueStatus,
    prepareVenueQueue,
    replaceAfterCurrentTrack,
    setVenueRequests,
    usePlayerStoreBase,
    venueRequests,
} from '/@/renderer/store/player.store';
import { useSettingsStore } from '/@/renderer/store/settings.store';
import { subscribePlayerProgress, useTimestampStoreBase } from '/@/renderer/store/timestamp.store';
import { logger } from '/@/renderer/utils/logger';
import { ServerType } from '/@/shared/types/domain-types';
import { Play, PlayerRepeat, PlayerStatus, PlayerType } from '/@/shared/types/types';

type Connection = 'checking' | 'connected' | 'disconnected' | 'retrying';
export const useVenuePairing = create<{ revision: number; status: Connection }>(() => ({
    revision: 0,
    status: 'checking',
}));

export function useVenuePlaylistControl(
    enabled: boolean,
    serverId?: null | string,
    userId?: null | string,
) {
    const revision = useVenuePairing((state) => state.revision);
    useEffect(() => {
        const monitor = window.api?.venuePlaylists;
        if (!enabled || !serverId || !userId || !monitor) return;
        const { currentServer, deviceId } = useAuthStore.getState();
        if (currentServer?.type !== ServerType.JELLYFIN) return;
        const controller = new AbortController();
        const { signal } = controller;
        let timer: ReturnType<typeof setTimeout>;
        let receipt: VenuePoll['receipt'];
        let controlReceipt: VenuePoll['controlReceipt'];
        let issueRequest: VenueReply['downloadIssueRequest'];
        const consumed =
            monitor.fullControls &&
            usePlayerStoreBase.subscribe(
                (state) => state.getCurrentSong(),
                (next, previous) => {
                    if (previous?._venueRequest && next?._uniqueId !== previous._uniqueId) {
                        queueMicrotask(() => {
                            const state = usePlayerStoreBase.getState();
                            if (
                                state.getCurrentSong()?._uniqueId !== previous._uniqueId &&
                                state.queue.songs[previous._uniqueId]
                            )
                                state.clearSelected([previous]);
                        });
                    }
                },
            );
        const active = () =>
            !signal.aborted &&
            useVenuePairing.getState().revision === revision &&
            useAuthStore.getState().currentServer?.id === serverId &&
            useAuthStore.getState().currentServer?.userId === userId;
        const report = (status: Connection) => {
            if (active() && useVenuePairing.getState().status !== status)
                useVenuePairing.setState({ status });
        };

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

        async function applyControl(command: VenueControlCommand, deadline: number) {
            const state = usePlayerStoreBase.getState();
            const valid = () => active() && performance.now() < deadline;
            if (!valid() || (state.getCurrentSong()?._uniqueId ?? '') !== command.track)
                return false;
            if (command.action === 'skip' && state.player.status !== PlayerStatus.PLAYING)
                return false;
            if (state.fadeToNextActive && command.action !== 'pause') return false;
            if (command.action === 'skip') {
                state.mediaFadeToNext();
                return usePlayerStoreBase.getState().fadeToNextActive;
            }
            if (command.action === 'queue') {
                const songs = await Promise.all(
                    command.ids!.map((id) =>
                        api.controller.getSongDetail({
                            apiClientProps: { serverId: serverId!, signal },
                            query: { id },
                        }),
                    ),
                );
                return (
                    valid() &&
                    songs.every(Boolean) &&
                    setVenueRequests(
                        songs.filter((song) => !!song),
                        command.track,
                        command.expectedQueue!,
                    )
                );
            }
            if (command.action === 'volume') {
                state.setVolume(command.volume!);
                return true;
            }
            if (command.action === 'pause') {
                state.mediaPause();
                return true;
            }
            if (command.action === 'fade-out' || command.action === 'fade-in') {
                const status =
                    command.action === 'fade-out' ? PlayerStatus.PAUSED : PlayerStatus.PLAYING;
                if (state.player.status === status) return false;
                fadeVenueStatus(status);
                await new Promise<void>((resolve) => setTimeout(resolve, 3100));
                return valid() && usePlayerStoreBase.getState().player.status === status;
            }
            state.mediaPlay();
            const track = usePlayerStoreBase.getState().getCurrentSong()?._uniqueId;
            return new Promise<boolean>((resolve) => {
                const done = (ok: boolean) => {
                    clearTimeout(timeout);
                    unsubscribe();
                    signal.removeEventListener('abort', cancel);
                    resolve(ok);
                };
                const cancel = () => done(false);
                const unsubscribe = subscribePlayerProgress((next, previous) => {
                    const current = usePlayerStoreBase.getState();
                    if (
                        valid() &&
                        current.getCurrentSong()?._uniqueId === track &&
                        current.player.status === PlayerStatus.PLAYING &&
                        next.timestamp > previous.timestamp
                    )
                        done(true);
                });
                const timeout = setTimeout(
                    cancel,
                    Math.min(7000, Math.max(1, deadline - performance.now())),
                );
                signal.addEventListener('abort', cancel, { once: true });
            });
        }

        const poll = async () => {
            if (!active()) return;
            let delay = 3000;
            try {
                const start = performance.now();
                const response = await monitor.poll({
                    controlReceipt,
                    controls:
                        monitor.fullControls &&
                        [PlayerType.LOCAL, PlayerType.WEB].includes(
                            useSettingsStore.getState().playback.type,
                        )
                            ? controlSnapshot()
                            : undefined,
                    current: snapshot(),
                    deviceId,
                    downloadHealth: getDownloadHealth(serverId!, userId!),
                    downloadIssues: getDownloadIssues(serverId!, userId!, issueRequest),
                    receipt,
                    userId: userId!,
                });
                report(response.enabled ? 'connected' : 'disconnected');
                if (!response.enabled || !active()) return;
                issueRequest = response.downloadIssueRequest;
                receipt = undefined;
                controlReceipt = undefined;
                if (response.command) {
                    const command = response.command;
                    const status = await apply(
                        command,
                        start + Math.min(15000, command.remainingMs),
                    ).catch(() => 'failed' as const);
                    receipt = { id: command.id, status };
                    delay = 0;
                } else if (monitor.fullControls && response.controlCommand) {
                    const command = response.controlCommand;
                    const applied = await applyControl(
                        command,
                        start + Math.min(12000, command.remainingMs),
                    ).catch(() => false);
                    controlReceipt = { id: command.id, status: applied ? 'applied' : 'failed' };
                    if (!applied)
                        logger.warn('Venue Control command could not be applied', {
                            action: command.action,
                        });
                    delay = 0;
                }
            } catch {
                report('retrying');
                delay = 5000;
            }
            if (active()) timer = setTimeout(poll, delay);
        };
        report('checking');
        void poll();
        return () => {
            controller.abort();
            if (consumed) consumed();
            clearTimeout(timer);
        };
    }, [enabled, revision, serverId, userId]);
}

function controlSnapshot(): NonNullable<VenuePoll['controls']> {
    const state = usePlayerStoreBase.getState(),
        song = state.getCurrentSong();
    return {
        artist: song?.artistName ?? '',
        canSkip: Boolean(state.getPlayerData().nextSong),
        duration: (song?.duration ?? 0) / 1000,
        fadeNext: true,
        fading: state.fadeToNextActive,
        queueBlocked: state.player.repeat === PlayerRepeat.ONE || state.player.pauseOnNextSongEnd,
        requests: venueRequests()
            .slice(0, 5)
            .map((item) => ({
                artist: item.artistName,
                id: item.id,
                key: item._uniqueId,
                name: item.name,
            })),
        title: song?.name ?? '',
        version: 1,
        volume: state.player.volume,
    };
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
