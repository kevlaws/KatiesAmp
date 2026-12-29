import type { Song } from '/@/shared/types/domain-types';
import type { FadeScope } from '/@/shared/types/smart-fades';

export type AutomaticAlbumResult = {
    failed: boolean;
    pending: string[];
    reasons?: { id: string; reason: VerificationReason }[];
    removedSongIds: string[];
    verified: string[];
};

export type AutomaticScan = {
    endsAt: number;
    id: string;
    verification?: { revision: string; scope: FadeScope };
};

export type DownloadCheckTrack = Pick<
    Song,
    | '_serverId'
    | 'bitRate'
    | 'codec'
    | 'container'
    | 'duration'
    | 'id'
    | 'sampleRate'
    | 'size'
    | 'updatedAt'
>;

export type OfflineAlbum = {
    automatic?: boolean;
    id: string;
    name: string;
    serverId: string;
    songIds: string[];
    syncedAt: string;
};

export type OfflineAlbumSyncRequest = {
    album: Pick<OfflineAlbum, 'automatic' | 'id' | 'name' | 'serverId'>;
    preserveExisting?: boolean;
    silent?: boolean;
    tracks: OfflineDownloadRequest[];
};

export type OfflineAlbumSyncResult = {
    album: OfflineAlbum;
    downloaded: number;
    removed: number;
    removedSongIds: string[];
    unchanged: number;
};

export type OfflineBatchDownloadRequest = {
    item: {
        ids: string[];
        name: string;
        serverId: string;
        type: OfflineDownloadItemType;
    };
    tracks: OfflineDownloadRequest[];
};

export type OfflineDownloadItemType = 'album' | 'playlist' | 'track';

export type OfflineDownloadRequest = {
    song: Song;
    url: string;
};

export type OfflineDownloadTask = {
    automatic?: boolean;
    bytesDownloaded: number;
    bytesTotal: number;
    completed: number;
    completedSongIds: string[];
    createdAt: string;
    error: null | string;
    failedSongIds: string[];
    historySaveFailed?: boolean;
    id: string;
    itemIds: string[];
    itemType: OfflineDownloadItemType;
    name: string;
    serverId: string;
    silent: boolean;
    songIds: string[];
    state: 'cancelled' | 'complete' | 'downloading' | 'error' | 'queued';
    total: number;
    updatedAt: string;
};

export type OfflineEntry = {
    albumIds: string[];
    downloadedAt: string;
    fileName: string;
    fingerprint: string;
    manual: boolean;
    playlistIds: string[];
    size: number;
    song: Song;
    verified?: { hash: string; stamp: string };
};

export type OfflinePlaybackSource = {
    filePath: string;
    trackGainDB?: number;
    url: string;
};

export type OfflinePlaylist = {
    id: string;
    name: string;
    serverId: string;
    songIds: string[];
    syncedAt: string;
    trackCount?: number;
};

export type OfflinePlaylistSyncRequest = {
    playlist: Pick<OfflinePlaylist, 'id' | 'name' | 'serverId'>;
    preserveExisting?: boolean;
    silent?: boolean;
    tracks: OfflineDownloadRequest[];
};

export type OfflinePlaylistSyncResult = {
    downloaded: number;
    playlist: OfflinePlaylist;
    removed: number;
    removedSongIds: string[];
    unchanged: number;
};

export type OfflineRetryRequest = {
    taskId: string;
    tracks: OfflineDownloadRequest[];
};

export type OfflineStorageInfo = {
    custom: boolean;
    defaultDirectory: string;
    directory: string;
};

export type VerificationReason =
    | 'analysis-missing'
    | 'catalogue-unavailable'
    | 'duration-mismatch'
    | 'size-mismatch'
    | 'track-not-indexed';
