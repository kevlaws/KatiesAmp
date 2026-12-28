import type {
    AutomaticAlbumResult,
    AutomaticScan,
    DownloadCheckTrack,
    OfflineAlbum,
    OfflineAlbumSyncRequest,
    OfflineAlbumSyncResult,
    OfflineBatchDownloadRequest,
    OfflineDownloadRequest,
    OfflineDownloadTask,
    OfflineEntry,
    OfflinePlaybackSource,
    OfflinePlaylist,
    OfflinePlaylistSyncRequest,
    OfflinePlaylistSyncResult,
    OfflineRetryRequest,
    OfflineStorageInfo,
} from '/@/shared/types/offline';
import type {
    CompanionPairingStatus,
    FadeRecording,
    FadeRequest,
    FadeScope,
    FadeUpdate,
    JellyfinFadeStatus,
} from '/@/shared/types/smart-fades';

import { ipcRenderer } from 'electron';

const download = (request: OfflineDownloadRequest): Promise<OfflineEntry> =>
    ipcRenderer.invoke('offline-download', request);

const downloadBatch = (request: OfflineBatchDownloadRequest): Promise<OfflineEntry[]> =>
    ipcRenderer.invoke('offline-download-batch', request);

const listDownloadTasks = (): Promise<OfflineDownloadTask[]> =>
    ipcRenderer.invoke('offline-download-tasks');

const cancelDownload = (taskId: string): Promise<boolean> =>
    ipcRenderer.invoke('offline-download-cancel', taskId);

const retryDownload = (request: OfflineRetryRequest): Promise<OfflineEntry[]> =>
    ipcRenderer.invoke('offline-download-retry', request);

const clearDownloadHistory = (): Promise<number> =>
    ipcRenderer.invoke('offline-download-history-clear');

const onDownloadProgress = (callback: (task: OfflineDownloadTask) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, task: OfflineDownloadTask) =>
        callback(task);
    ipcRenderer.on('offline-download-progress', listener);
    return () => ipcRenderer.removeListener('offline-download-progress', listener);
};

const getStorageInfo = (): Promise<OfflineStorageInfo> => ipcRenderer.invoke('offline-storage-get');

const list = (): Promise<OfflineEntry[]> => ipcRenderer.invoke('offline-list');

const listPlaylists = (): Promise<OfflinePlaylist[]> => ipcRenderer.invoke('offline-playlist-list');

const listAlbums = (): Promise<OfflineAlbum[]> => ipcRenderer.invoke('offline-album-list');

const remove = (serverId: string, songId: string): Promise<boolean> =>
    ipcRenderer.invoke('offline-remove', serverId, songId);

const resolve = (
    serverId: string,
    songId: string,
    readTrackGain = false,
): Promise<null | OfflinePlaybackSource> =>
    ipcRenderer.invoke('offline-resolve', serverId, songId, readTrackGain);

const selectStorageDirectory = (): Promise<null | string> =>
    ipcRenderer.invoke('offline-storage-select');

const setStorageDirectory = (directory: null | string): Promise<OfflineStorageInfo> =>
    ipcRenderer.invoke('offline-storage-set', directory);

const removePlaylist = (serverId: string, playlistId: string): Promise<number> =>
    ipcRenderer.invoke('offline-playlist-remove', serverId, playlistId);

const removeAlbum = (serverId: string, albumId: string): Promise<number> =>
    ipcRenderer.invoke('offline-album-remove', serverId, albumId);

const syncAlbum = (request: OfflineAlbumSyncRequest): Promise<OfflineAlbumSyncResult> =>
    ipcRenderer.invoke('offline-album-sync', request);

const syncPlaylist = (request: OfflinePlaylistSyncRequest): Promise<OfflinePlaylistSyncResult> =>
    ipcRenderer.invoke('offline-playlist-sync', request);

export const offline = {
    automaticAlbum: (
        scan: AutomaticScan,
        request: OfflineAlbumSyncRequest,
    ): Promise<AutomaticAlbumResult> =>
        ipcRenderer.invoke('offline-automatic-album', scan, request),
    automaticWindow: (id: string, protectedIds?: string[]): void =>
        ipcRenderer.send('offline-automatic-window', id, protectedIds),
    cancelDownload,
    clearDownloadHistory,
    companionFades: Boolean(ipcRenderer.sendSync('smart-fades-enabled')),
    download,
    downloadBatch,
    fadeRecording: (request: FadeRequest): Promise<FadeRecording | null> =>
        ipcRenderer.invoke('smart-fade-recording', request),
    getStorageInfo,
    inspectDownloads: (
        tracks: DownloadCheckTrack[],
        verification?: AutomaticScan['verification'],
    ): Promise<Pick<AutomaticAlbumResult, 'pending' | 'verified'>> =>
        ipcRenderer.invoke('offline-inspect-downloads', tracks, verification),
    jellyfinFades: (scope: FadeScope, update?: FadeUpdate): Promise<JellyfinFadeStatus> =>
        ipcRenderer.invoke('jellyfin-fade-sync', scope, update),
    list,
    listAlbums,
    listDownloadTasks,
    listPlaylists,
    onDownloadProgress,
    pairCompanion: (code: string, media: string): Promise<CompanionPairingStatus> =>
        ipcRenderer.invoke('companion-pair-player', code, media),
    pairingStatus: (): CompanionPairingStatus => ipcRenderer.sendSync('companion-pairing-status'),
    remove,
    removeAlbum,
    removePlaylist,
    resolve,
    retryDownload,
    reviewCompanion: (code: string): Promise<{ endpoint: string; fingerprint: string }> =>
        ipcRenderer.invoke('companion-review-code', code),
    selectStorageDirectory,
    setStorageDirectory,
    syncAlbum,
    syncPlaylist,
};

export type Offline = typeof offline;
