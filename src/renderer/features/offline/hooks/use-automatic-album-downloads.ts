import type { DownloadCheckTrack } from '/@/shared/types/offline';
import type { QueryClient } from '@tanstack/react-query';

import isElectron from 'is-electron';
import { useEffect } from 'react';

import { api } from '/@/renderer/api';
import { refreshOfflineDownloads } from '/@/renderer/features/offline/offline-download.store';
import {
    getAutomaticDownloadDeviceId,
    isAutomaticAlbumSuppressedForWindow,
} from '/@/renderer/features/offline/utils/automatic-album-download-state';
import { loadAutomaticAlbumInventory } from '/@/renderer/features/offline/utils/automatic-album-inventory';
import { createAutomaticDownloadWindowScheduler } from '/@/renderer/features/offline/utils/automatic-download-window';
import {
    downloadReport,
    getDownloadHealth,
} from '/@/renderer/features/offline/utils/download-health';
import { confirmAutomaticLibrary } from '/@/renderer/features/player/audio-player/hooks/use-jellyfin-fades';
import { useVenuePairing } from '/@/renderer/features/player/hooks/use-venue-playlist-control';
import { usePlayerStoreBase } from '/@/renderer/store/player.store';
import { logger } from '/@/renderer/utils/logger';
import { LibraryItem } from '/@/shared/types/domain-types';
import { PlayerStatus } from '/@/shared/types/types';

type UseAutomaticAlbumDownloadsOptions = {
    enabled: boolean;
    endTime: string;
    queryClient: QueryClient;
    serverId: string;
    startTime: string;
    userId?: null | string;
};

export const useAutomaticAlbumDownloads = ({
    enabled,
    endTime,
    queryClient,
    serverId,
    startTime,
    userId,
}: UseAutomaticAlbumDownloadsOptions) => {
    useEffect(() => {
        if (!isElectron() || !serverId || !userId) return;
        const report = downloadReport(serverId, userId);
        if (!enabled) {
            report.publish('disabled');
            return;
        }
        report.enable();
        const startup = new AbortController();
        const deviceId = `${getAutomaticDownloadDeviceId(window.localStorage)}:${serverId}`;
        let unfinished = false;
        const scheduler = createAutomaticDownloadWindowScheduler({
            deviceId,
            endTime,
            onError: (error, retryAt) => {
                report.publish(retryAt ? 'retrying' : 'failed');
                unfinished = Boolean(retryAt);
                logger.warn('Automatic album download window failed', { error, retryAt, serverId });
            },
            onWindowClose: () => {
                if (unfinished) report.publish('failed');
                unfinished = false;
            },
            onWindowOpen: async (downloadWindow, signal) => {
                startup.abort();
                unfinished = true;
                report.start();
                const id = crypto.randomUUID();
                const endsAt = downloadWindow.endAt.getTime();
                logger.info('Automatic album download window opened', {
                    endAt: downloadWindow.endAt.toISOString(),
                    offsetMinutes: downloadWindow.offsetMinutes,
                    serverId,
                    startAt: downloadWindow.startAt.toISOString(),
                });
                const inventory = await loadAutomaticAlbumInventory({
                    client: api.controller,
                    serverId,
                    signal,
                });
                if (signal.aborted) return;
                for (const { album, tracks } of inventory.items)
                    for (const song of tracks) report.expect(song.id, song, album.name);
                report.publish('checking');
                const library = await confirmAutomaticLibrary(serverId, userId);
                if (signal.aborted) return;
                const verification = library?.cached ? undefined : library;
                const scan = { endsAt, id, verification };
                // Protect both decks as playback advances during a long download.
                const protect = () => {
                    const { currentSong, nextSong, status } = usePlayerStoreBase
                        .getState()
                        .getPlayerData();
                    const protectedIds =
                        status === PlayerStatus.PLAYING
                            ? [currentSong, nextSong].flatMap((song) =>
                                  song?._serverId === serverId ? [song.id] : [],
                              )
                            : [];
                    window.api.offline.automaticWindow(id, protectedIds);
                };
                const unsubscribe = usePlayerStoreBase.subscribe(
                    (state) =>
                        [
                            state.player.status,
                            state.player.index,
                            state.player.shuffle,
                            state.queue,
                        ] as const,
                    protect,
                    { equalityFn: (a, b) => a.every((v, i) => v === b[i]) },
                );
                const close = () => {
                    unsubscribe();
                    window.api.offline.automaticWindow(id);
                };
                signal.addEventListener('abort', close, { once: true });
                let failed = false;
                let deferred = false;
                let attempted = false;
                try {
                    protect();
                    for (const { album, tracks } of inventory.items) {
                        if (signal.aborted) return;
                        if (Date.now() >= endsAt) throw new Error('Download window ended');
                        if (
                            isAutomaticAlbumSuppressedForWindow(
                                window.localStorage,
                                serverId,
                                userId,
                                album.id,
                                downloadWindow,
                            )
                        ) {
                            deferred = true;
                            continue;
                        }
                        if (
                            !tracks.length ||
                            (album.songCount && tracks.length < album.songCount)
                        ) {
                            failed = true;
                            continue;
                        }
                        attempted = true;
                        try {
                            const result = await window.api.offline.automaticAlbum(scan, {
                                album: {
                                    automatic: true,
                                    id: album.id,
                                    name: album.name,
                                    serverId,
                                },
                                silent: true,
                                tracks: tracks.map((song) => ({
                                    song,
                                    url: api.controller.getDownloadUrl({
                                        apiClientProps: { serverId },
                                        query: { id: song.id },
                                    }),
                                })),
                            });
                            if (signal.aborted) return;
                            report.record(
                                tracks.map((song) => song.id),
                                result,
                            );
                            if (result.failed) failed = true;
                            usePlayerStoreBase
                                .getState()
                                .removeUnavailableSongs(serverId, result.removedSongIds, {
                                    id: album.id,
                                    type: LibraryItem.ALBUM,
                                });
                        } catch (error) {
                            if (signal.aborted) return;
                            failed = true;
                            logger.warn('Automatic album synchronization failed', {
                                albumId: album.id,
                                error,
                                serverId,
                            });
                        }
                    }
                } finally {
                    signal.removeEventListener('abort', close);
                    if (!signal.aborted) close();
                }
                if (attempted) {
                    await Promise.all([
                        refreshOfflineDownloads(),
                        queryClient.invalidateQueries({
                            queryKey: [serverId, 'offline-status'],
                        }),
                        queryClient.invalidateQueries({
                            queryKey: [serverId, 'offline-album-status'],
                        }),
                    ]);
                }
                if (signal.aborted) return;
                if (failed) throw new Error('Some automatic albums did not finish');
                if (attempted && library?.cached)
                    throw new Error('File verification temporarily unavailable');
                unfinished = false;
                if (deferred) report.publish('deferred');
                else report.finish('scheduled', window.localStorage);
            },
            startTime,
        });

        const refreshSchedule = () => scheduler.refresh();
        const handleVisibilityChange = () => {
            if (!document.hidden) scheduler.refresh();
        };
        window.addEventListener('focus', refreshSchedule);
        window.addEventListener('online', refreshSchedule);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        scheduler.start();

        // Wait for a paired connection and let playback initialise first. A scheduled check
        // always wins, even if the window opens while a metadata request is in flight.
        const initialState = getDownloadHealth(serverId, userId)?.state;
        if (
            !startup.signal.aborted &&
            (!initialState || initialState === 'waiting' || initialState === 'checking')
        ) {
            const queueCheck = () => {
                if (useVenuePairing.getState().status !== 'connected') return;
                unsubscribe();
                const timer = setTimeout(() => {
                    void checkSavedTracks(serverId, userId, startup.signal);
                }, 5000);
                startup.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
            };
            const unsubscribe = useVenuePairing.subscribe(queueCheck);
            startup.signal.addEventListener('abort', unsubscribe, { once: true });
            queueCheck();
        }

        return () => {
            startup.abort();
            scheduler.dispose();
            window.removeEventListener('focus', refreshSchedule);
            window.removeEventListener('online', refreshSchedule);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [enabled, endTime, queryClient, serverId, startTime, userId]);
};

async function checkSavedTracks(serverId: string, userId: string, signal: AbortSignal) {
    const report = downloadReport(serverId, userId);
    report.start();
    try {
        const { items } = await loadAutomaticAlbumInventory({
            background: true,
            client: api.controller,
            serverId,
            signal,
        });
        if (signal.aborted) return;
        const tracks = new Map<string, DownloadCheckTrack>();
        for (const item of items) {
            if (!item.tracks.length || item.tracks.length < (item.album.songCount ?? 0))
                throw new Error('Incomplete album inventory');
            for (const song of item.tracks) {
                report.expect(song.id, song, item.album.name);
                tracks.set(song.id, {
                    _serverId: song._serverId,
                    bitRate: song.bitRate,
                    codec: song.codec,
                    container: song.container,
                    duration: song.duration,
                    id: song.id,
                    sampleRate: song.sampleRate,
                    size: song.size,
                    updatedAt: song.updatedAt,
                });
            }
        }
        const library = await confirmAutomaticLibrary(serverId, userId, 'startup');
        if (signal.aborted) return;
        const result = await window.api.offline.inspectDownloads(
            [...tracks.values()],
            library?.cached ? undefined : library,
        );
        if (signal.aborted) return;
        report.record([...tracks.keys()], result);
        report.finish('startup', window.localStorage);
    } catch (error) {
        if (signal.aborted) return;
        report.publish('failed');
        logger.warn('Startup download check failed', { error, serverId });
    }
}
