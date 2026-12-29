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
import type { FadeRequest } from '/@/shared/types/smart-fades';

import { app, BrowserWindow, dialog, ipcMain, net } from 'electron';
import {
    CouldNotDetermineFileTypeError,
    parseFile,
    UnsupportedFileTypeError,
} from 'music-metadata';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { parseCompanionPairing } from './companion-transport';
import {
    expectedAudioHash,
    fileDigest,
    fileStamp,
    pairCompanion,
    pairingStatus,
    resolveFade,
    syncJellyfinFades,
} from './smart-fades';

import { store } from '/@/main/features/core/settings';
import log from '/@/main/logger';

type OfflineManifest = {
    albums: Record<string, OfflineAlbum>;
    entries: Record<string, OfflineEntry>;
    playlists: Record<string, OfflinePlaylist>;
    version: 3;
};

type OfflineManifestV1 = {
    entries: Record<
        string,
        Omit<OfflineEntry, 'albumIds' | 'fingerprint' | 'manual' | 'playlistIds'>
    >;
    version: 1;
};

type OfflineManifestV2 = {
    entries: Record<string, Omit<OfflineEntry, 'albumIds'>>;
    playlists: Record<string, OfflinePlaylist>;
    version: 2;
};

const EMPTY_MANIFEST: OfflineManifest = { albums: {}, entries: {}, playlists: {}, version: 3 };
const OFFLINE_DIRECTORY_SETTING = 'offline_download_directory';
const activeJobs = new Map<
    string,
    { cancelled: boolean; controllers: Set<AbortController>; scanId?: string }
>();
const downloadTasks = new Map<string, OfflineDownloadTask>();
const lastTaskEmit = new Map<string, number>();
const trackDownloadLocks = new Map<string, Promise<void>>();
let activeDownloadCount = 0;
let downloadTaskUpdate: null | Promise<void> = null;
const downloadWaiters: Array<() => void> = [];
let tasksLoaded: null | Promise<void> = null;
let manifestUpdate = Promise.resolve();
let pendingWrites = 0;
function trackWrite<T>(operation: Promise<T>): Promise<T> {
    pendingWrites++;
    return operation.finally(() => {
        pendingWrites--;
    });
}

export const offlineBusy = () =>
    Boolean(activeScan || activeJobs.size || activeDownloadCount || pendingWrites);

const renameWithRetry = async (source: string, destination: string) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            await fs.rename(source, destination);
            return;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if ((code !== 'EBUSY' && code !== 'EPERM') || attempt === 2) throw error;
            await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
    }
};

const replaceFile = async (temporaryPath: string, filePath: string) => {
    const backupPath = `${filePath}.bak`;
    await fs.rm(backupPath, { force: true });

    let hasBackup = false;
    try {
        await renameWithRetry(filePath, backupPath);
        hasBackup = true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    try {
        await renameWithRetry(temporaryPath, filePath);
    } catch (error) {
        if (hasBackup) {
            await renameWithRetry(backupPath, filePath).catch((restoreError) => {
                log.error('Failed to restore a backup after replacing an offline data file', {
                    filePath,
                    restoreError,
                });
            });
        }
        throw error;
    }
    if (hasBackup) {
        await fs.rm(backupPath, { force: true }).catch((error) => {
            log.warn('Failed to remove an old offline data backup', { backupPath, error });
        });
    }
};

const readTextFileWithBackup = async (filePath: string) => {
    try {
        return await fs.readFile(filePath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return fs.readFile(`${filePath}.bak`, 'utf8');
    }
};

const getDownloadTasksPath = () => path.join(app.getPath('userData'), 'offline-jobs.json');

const completedState = { error: null, historySaveFailed: false, state: 'complete' } as const;

const writeDownloadTasks = async (completing?: OfflineDownloadTask) => {
    const tasks = [...downloadTasks.values()]
        .filter((task) => !task.silent)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 50)
        .map((task) => (task === completing ? { ...task, ...completedState } : task));
    const filePath = getDownloadTasksPath();
    const temporaryPath = `${filePath}.tmp`;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(temporaryPath, `${JSON.stringify(tasks, null, 2)}\n`, 'utf8');
    await replaceFile(temporaryPath, filePath);
};

const persistDownloadTasks = (completing?: OfflineDownloadTask) => {
    const operation = (downloadTaskUpdate ?? Promise.resolve()).then(async () => {
        try {
            await writeDownloadTasks(completing);
        } catch (error) {
            if (!completing) throw error;
            // Retry only the history write. The audio and manifest are already saved.
            await writeDownloadTasks(completing);
        }
        // Polling and subsequent queued writes must see completion in the same order.
        if (completing) Object.assign(completing, completedState);
    });
    const handledOperation = operation.catch((error) => {
        log.warn('Failed to persist offline download history', error);
        if (completing) {
            completing.state = 'error';
            completing.historySaveFailed = true;
            completing.error = 'Music saved, but download history could not be saved';
        }
    });
    const queued = trackWrite(handledOperation).finally(() => {
        if (downloadTaskUpdate === queued) downloadTaskUpdate = null;
    });
    downloadTaskUpdate = queued;
    return queued;
};

// Only an approved quit reaches this point. Never wait for network downloads.
let waitingToQuit = false;
app.on('will-quit', async function flushHistory(event) {
    if (!downloadTaskUpdate) return;
    event.preventDefault();
    if (waitingToQuit) return;
    waitingToQuit = true;
    const timeout = delay(3000, 'timeout', { ref: false });
    if ((await Promise.race([downloadTaskUpdate, timeout])) === 'timeout') {
        log.warn('Timed out saving download history on quit');
    }
    app.off('will-quit', flushHistory);
    app.quit();
});

const ensureTasksLoaded = () => {
    tasksLoaded ??= (async () => {
        try {
            const contents = await readTextFileWithBackup(getDownloadTasksPath());
            const tasks = JSON.parse(contents) as OfflineDownloadTask[];
            let changed = false;
            for (const task of tasks.slice(0, 50)) {
                if (task.state === 'downloading' || task.state === 'queued') {
                    task.state = 'error';
                    task.error = 'Download interrupted when KatiesAmp closed';
                    task.failedSongIds = task.songIds.filter(
                        (songId) => !task.completedSongIds?.includes(songId),
                    );
                    changed = true;
                }
                task.completedSongIds ??= [];
                task.failedSongIds ??= [];
                downloadTasks.set(task.id, task);
            }
            if (changed) await persistDownloadTasks();
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                log.warn('Failed to restore offline download history', error);
            }
        }
    })();
    return tasksLoaded;
};

const emitTask = (task: OfflineDownloadTask, force = false) => {
    const now = Date.now();
    if (!force && now - (lastTaskEmit.get(task.id) ?? 0) < 100) return;

    task.updatedAt = new Date(now).toISOString();
    lastTaskEmit.set(task.id, now);
    for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.send('offline-download-progress', task);
    }
    if (force && !task.silent && task.state !== 'complete' && !task.historySaveFailed) {
        void persistDownloadTasks();
    }
};

const completeTask = async (task: OfflineDownloadTask) => {
    task.bytesTotal = Math.max(task.bytesTotal, task.bytesDownloaded);
    task.bytesDownloaded = task.bytesTotal;
    if (task.silent) task.state = 'complete';
    else await persistDownloadTasks(task);
    emitTask(task, true);
};

const createTask = async (
    item: OfflineBatchDownloadRequest['item'],
    tracks: OfflineDownloadRequest[],
    silent = false,
    automatic = false,
): Promise<OfflineDownloadTask> => {
    await ensureTasksLoaded();
    const finishedTasks = [...downloadTasks.values()]
        .filter(
            (task) =>
                task.state === 'cancelled' || task.state === 'complete' || task.state === 'error',
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (downloadTasks.size >= 50 && finishedTasks.length > 0) {
        const finishedTask = finishedTasks.shift();
        if (!finishedTask) break;
        downloadTasks.delete(finishedTask.id);
        lastTaskEmit.delete(finishedTask.id);
    }

    const now = new Date().toISOString();
    const task: OfflineDownloadTask = {
        automatic,
        bytesDownloaded: 0,
        bytesTotal: tracks.reduce((total, track) => total + Math.max(0, track.song.size || 0), 0),
        completed: 0,
        completedSongIds: [],
        createdAt: now,
        error: null,
        failedSongIds: [],
        id: randomUUID(),
        itemIds: item.ids,
        itemType: item.type,
        name: item.name,
        serverId: item.serverId,
        silent,
        songIds: tracks.map((track) => track.song.id),
        state: 'queued',
        total: tracks.length,
        updatedAt: now,
    };
    downloadTasks.set(task.id, task);
    activeJobs.set(task.id, { cancelled: false, controllers: new Set() });
    emitTask(task, true);
    return task;
};

const acquireDownloadSlot = async () => {
    if (activeDownloadCount >= 3) {
        await new Promise<void>((resolve) => downloadWaiters.push(resolve));
    }
    activeDownloadCount += 1;
    return () => {
        activeDownloadCount -= 1;
        downloadWaiters.shift()?.();
    };
};

const acquireTrackDownloadLock = async (key: string) => {
    const previous = trackDownloadLocks.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
        releaseCurrent = resolve;
    });
    const queued = previous.then(() => current);
    trackDownloadLocks.set(key, queued);
    await previous;

    let released = false;
    return () => {
        if (released) return;
        released = true;
        releaseCurrent();
        if (trackDownloadLocks.get(key) === queued) trackDownloadLocks.delete(key);
    };
};

const getDefaultOfflineRoot = () => path.join(app.getPath('userData'), 'offline');
const getManifestPath = () => path.join(getDefaultOfflineRoot(), 'manifest.json');
const getOfflineRoot = () => {
    const configuredDirectory = store.get(OFFLINE_DIRECTORY_SETTING);
    return typeof configuredDirectory === 'string' && path.isAbsolute(configuredDirectory)
        ? path.resolve(configuredDirectory)
        : getDefaultOfflineRoot();
};
const getEntryKey = (serverId: string, songId: string) => `${serverId}:${songId}`;
const getAlbumKey = (serverId: string, albumId: string) => `${serverId}:${albumId}`;
const getPlaylistKey = (serverId: string, playlistId: string) => `${serverId}:${playlistId}`;
const hashPart = (value: string) => createHash('sha256').update(value).digest('hex');

const getFingerprint = (song: DownloadCheckTrack) =>
    JSON.stringify([
        song.updatedAt,
        song.size,
        song.duration,
        song.bitRate,
        song.codec,
        song.container,
        song.sampleRate,
    ]);

const getPositiveFileSize = (value: null | number | string | undefined) => {
    const size = typeof value === 'string' ? Number(value) : value;
    return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 ? size : null;
};

const AUDIO_CONTAINERS_WITH_METADATA_VALIDATION = new Set([
    'aac',
    'aif',
    'aiff',
    'ape',
    'asf',
    'dff',
    'dsf',
    'flac',
    'm4a',
    'mp3',
    'mp4',
    'mpc',
    'ogg',
    'opus',
    'wav',
    'webm',
    'wma',
    'wv',
]);

const resolveEntryPath = (fileName: string, directory = getOfflineRoot()) => {
    const root = path.resolve(directory);
    const filePath = path.resolve(root, fileName);
    const relativePath = path.relative(root, filePath);
    return relativePath &&
        relativePath !== '..' &&
        !relativePath.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativePath)
        ? filePath
        : null;
};

const resolveValidEntryFile = async (entry: OfflineEntry, directory = getOfflineRoot()) => {
    const filePath = resolveEntryPath(entry.fileName, directory);
    if (!filePath) return null;

    try {
        const fileStat = await fs.stat(filePath);
        if (!fileStat.isFile() || fileStat.size <= 0) return null;

        const recordedSize = getPositiveFileSize(entry.size);
        if (recordedSize !== null && fileStat.size !== recordedSize) return null;

        const sourceSize = getPositiveFileSize(entry.song.size);
        if (sourceSize !== null && fileStat.size !== sourceSize) return null;

        return { filePath, size: fileStat.size };
    } catch {
        return null;
    }
};

const assertCompleteDownload = async (
    temporaryPath: string,
    request: OfflineDownloadRequest,
    response: Response,
) => {
    const fileStat = await fs.stat(temporaryPath);
    if (!fileStat.isFile() || fileStat.size <= 0) {
        throw new Error(`Offline download is empty for ${request.song.name}`);
    }

    const responseSize = getPositiveFileSize(response.headers.get('content-length'));
    if (responseSize !== null && fileStat.size !== responseSize) {
        throw new Error(
            `Offline download size mismatch for ${request.song.name}: expected ${responseSize} bytes, received ${fileStat.size}`,
        );
    }

    const sourceSize = getPositiveFileSize(request.song.size);
    if (sourceSize !== null && fileStat.size !== sourceSize) {
        throw new Error(
            `Offline download size mismatch for ${request.song.name}: expected ${sourceSize} bytes, received ${fileStat.size}`,
        );
    }

    return fileStat;
};

const assertPlayableDownload = async (temporaryPath: string, request: OfflineDownloadRequest) => {
    let metadata;
    try {
        metadata = await parseFile(temporaryPath, { duration: true, skipCovers: true });
    } catch (error) {
        const container = request.song.container?.toLowerCase().replace(/[^a-z0-9]/g, '');
        const requiresMetadataValidation = AUDIO_CONTAINERS_WITH_METADATA_VALIDATION.has(
            container || '',
        );
        const metadataUnavailable =
            !requiresMetadataValidation &&
            (error instanceof UnsupportedFileTypeError ||
                error instanceof CouldNotDetermineFileTypeError);
        if (metadataUnavailable) {
            log.warn('Skipping offline audio metadata validation for an unsupported format', {
                container,
                serverId: request.song._serverId,
                songId: request.song.id,
            });
            return;
        }

        throw new Error(`Offline download audio validation failed for ${request.song.name}`, {
            cause: error,
        });
    }

    if (metadata.format.hasAudio === false) {
        throw new Error(`Offline download contains no audio for ${request.song.name}`);
    }

    const actualDuration = metadata.format.duration;
    const expectedDuration =
        typeof request.song.duration === 'number' && request.song.duration > 0
            ? request.song.duration / 1000
            : null;
    if (
        expectedDuration !== null &&
        typeof actualDuration === 'number' &&
        Number.isFinite(actualDuration) &&
        actualDuration > 0
    ) {
        const allowedShortfall = Math.max(2, expectedDuration * 0.05);
        if (actualDuration + allowedShortfall < expectedDuration) {
            throw new Error(
                `Offline download duration mismatch for ${request.song.name}: expected about ${expectedDuration.toFixed(1)} seconds, received ${actualDuration.toFixed(1)}`,
            );
        }
    }
};

const getStorageInfo = (): OfflineStorageInfo => {
    const defaultDirectory = path.resolve(getDefaultOfflineRoot());
    const directory = path.resolve(getOfflineRoot());
    return {
        custom: directory !== defaultDirectory,
        defaultDirectory,
        directory,
    };
};

const getExtension = (request: OfflineDownloadRequest) => {
    const container = request.song.container?.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (container) return container;

    try {
        const extension = path.extname(new URL(request.url).pathname).slice(1).toLowerCase();
        if (/^[a-z0-9]{1,10}$/.test(extension)) return extension;
    } catch {
        // The URL is validated by net.fetch below.
    }

    return 'audio';
};

const readManifest = async (): Promise<OfflineManifest> => {
    try {
        const contents = await readTextFileWithBackup(getManifestPath());
        const parsed = JSON.parse(contents) as
            | OfflineManifest
            | OfflineManifestV1
            | OfflineManifestV2;
        if (parsed.version === 3 && parsed.albums && parsed.entries && parsed.playlists)
            return parsed;
        if (parsed.version === 2 && parsed.entries && parsed.playlists) {
            return {
                albums: {},
                entries: Object.fromEntries(
                    Object.entries(parsed.entries).map(([key, entry]) => [
                        key,
                        { ...entry, albumIds: [] },
                    ]),
                ),
                playlists: parsed.playlists,
                version: 3,
            };
        }
        if (parsed.version === 1 && parsed.entries) {
            return {
                albums: {},
                entries: Object.fromEntries(
                    Object.entries(parsed.entries).map(([key, entry]) => [
                        key,
                        {
                            ...entry,
                            albumIds: [],
                            fingerprint: getFingerprint(entry.song),
                            manual: true,
                            playlistIds: [],
                        },
                    ]),
                ),
                playlists: {},
                version: 3,
            };
        }
        return { ...EMPTY_MANIFEST, albums: {}, entries: {}, playlists: {} };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            log.warn('Failed to read offline manifest; starting with an empty manifest', error);
        }
        return { ...EMPTY_MANIFEST, albums: {}, entries: {}, playlists: {} };
    }
};

const writeManifest = async (manifest: OfflineManifest) => {
    await fs.mkdir(getDefaultOfflineRoot(), { recursive: true });
    const manifestPath = getManifestPath();
    const temporaryPath = `${manifestPath}.tmp`;
    await fs.writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await replaceFile(temporaryPath, manifestPath);
};

const migrateStorage = async (directory: null | string): Promise<OfflineStorageInfo> => {
    const sourceDirectory = path.resolve(getOfflineRoot());
    const defaultDirectory = path.resolve(getDefaultOfflineRoot());
    const targetDirectory = directory ? path.resolve(directory) : defaultDirectory;

    if (directory && !path.isAbsolute(directory)) {
        throw new Error('Offline download location must be an absolute path');
    }

    if (sourceDirectory === targetDirectory) {
        if (targetDirectory === defaultDirectory) {
            store.delete(OFFLINE_DIRECTORY_SETTING);
        } else {
            store.set(OFFLINE_DIRECTORY_SETTING, targetDirectory);
        }
        return getStorageInfo();
    }

    await fs.mkdir(targetDirectory, { recursive: true });
    const writeTestPath = path.join(
        targetDirectory,
        `.katiesamp-write-test-${process.pid}-${Date.now()}`,
    );
    try {
        await fs.writeFile(writeTestPath, '');
    } finally {
        await fs.rm(writeTestPath, { force: true });
    }

    const manifest = await readManifest();
    const copiedFiles: Array<{ source: string; target: string }> = [];

    for (const entry of Object.values(manifest.entries)) {
        const sourcePath = resolveEntryPath(entry.fileName, sourceDirectory);
        const targetPath = resolveEntryPath(entry.fileName, targetDirectory);
        if (!sourcePath || !targetPath) continue;

        const sourceExists = await fs
            .access(sourcePath)
            .then(() => true)
            .catch(() => false);
        if (!sourceExists) continue;

        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        const temporaryPath = `${targetPath}.migrating`;
        try {
            await fs.rm(temporaryPath, { force: true });
            await fs.copyFile(sourcePath, temporaryPath);
            await fs.rm(targetPath, { force: true });
            await fs.rename(temporaryPath, targetPath);
            copiedFiles.push({ source: sourcePath, target: targetPath });
        } catch (error) {
            await fs.rm(temporaryPath, { force: true });
            throw error;
        }
    }

    if (targetDirectory === defaultDirectory) {
        store.delete(OFFLINE_DIRECTORY_SETTING);
    } else {
        store.set(OFFLINE_DIRECTORY_SETTING, targetDirectory);
    }

    for (const file of copiedFiles) {
        try {
            await fs.rm(file.source, { force: true });
            await fs.rmdir(path.dirname(file.source)).catch(() => undefined);
        } catch (error) {
            log.warn('Failed to remove an old offline track after migration', {
                error,
                filePath: file.source,
            });
        }
    }

    log.info('Offline download location changed', {
        directory: targetDirectory,
        movedFiles: copiedFiles.length,
    });
    return getStorageInfo();
};

const setStorageDirectory = (directory: null | string): Promise<OfflineStorageInfo> => {
    const operation = trackWrite(manifestUpdate.then(() => migrateStorage(directory)));
    manifestUpdate = operation.then(
        () => undefined,
        () => undefined,
    );
    return operation;
};

const updateManifest = <T>(update: (manifest: OfflineManifest) => Promise<T> | T): Promise<T> => {
    const operation = trackWrite(
        manifestUpdate.then(async () => {
            const manifest = await readManifest();
            const result = await update(manifest);
            await writeManifest(manifest);
            return result;
        }),
    );
    manifestUpdate = operation.then(
        () => undefined,
        () => undefined,
    );
    return operation;
};

const readManifestSnapshot = (): Promise<OfflineManifest> => {
    const operation = manifestUpdate.then(() => readManifest());
    manifestUpdate = operation.then(
        () => undefined,
        () => undefined,
    );
    return operation;
};

export const resolveOfflineSource = async (
    serverId: string,
    songId: string,
    readTrackGain = false,
): Promise<null | OfflinePlaybackSource> => {
    const manifest = await readManifest();
    const entry = manifest.entries[getEntryKey(serverId, songId)];
    if (!entry) return null;

    const validFile = await resolveValidEntryFile(entry);
    if (!validFile) return null;

    const url = new URL('feishin-offline://media');
    url.searchParams.set('serverId', serverId);
    url.searchParams.set('songId', songId);

    let trackGainDB: number | undefined;
    if (readTrackGain) {
        try {
            const { common } = await parseFile(validFile.filePath, { skipCovers: true });
            if (Number.isFinite(common.replaygain_track_gain?.dB)) {
                trackGainDB = common.replaygain_track_gain?.dB;
            }
        } catch {
            // An unreadable tag still allows playback with the catalogue gain.
        }
    }
    return { filePath: validFile.filePath, trackGainDB, url: url.toString() };
};

type AlbumCheck = {
    expected: Map<string, string>;
    scan: AutomaticScan;
    verified: Map<string, NonNullable<OfflineEntry['verified']>>;
};
type Ownership = { albumId?: string; check?: AlbumCheck; manual?: boolean; playlistId?: string };

let activeScan: undefined | { id: string; protectedIds: Set<string> };
function assertWindow(check?: AlbumCheck, replacing?: string) {
    if (!check) return;
    if (activeScan?.id !== check.scan.id || Date.now() >= check.scan.endsAt)
        throw new Error('Download window ended');
    if (replacing && activeScan.protectedIds.has(replacing))
        throw new Error('Replacement deferred during playback');
}

const download = async (
    request: OfflineDownloadRequest,
    ownership: Ownership = { manual: true },
    onBytes?: (bytes: number) => void,
    signal?: AbortSignal,
): Promise<OfflineEntry> => {
    const entryKey = getEntryKey(request.song._serverId, request.song.id);
    const serverDirectory = hashPart(request.song._serverId);
    const expected = ownership.check?.expected.get(request.song.id);
    const directory = path.join(getOfflineRoot(), serverDirectory);
    const temporaryPath = path.join(directory, `${randomUUID()}.part`);
    let staged: string | undefined;
    const releaseTrack = await acquireTrackDownloadLock(entryKey);

    try {
        signal?.throwIfAborted();
        const manifest = await readManifestSnapshot();
        const reusableEntry = manifest.entries[entryKey];
        if (reusableEntry?.fingerprint === getFingerprint(request.song)) {
            const reusableFile = await resolveValidEntryFile(reusableEntry);

            if (
                reusableFile &&
                (!expected ||
                    (await fileDigest(reusableFile.filePath, reusableEntry.verified)).hash ===
                        expected)
            ) {
                const entry = await updateManifest(
                    async (nextManifest): Promise<null | OfflineEntry> => {
                        const existing = nextManifest.entries[entryKey];
                        if (existing?.fingerprint !== getFingerprint(request.song)) return null;
                        if (!(await resolveValidEntryFile(existing))) return null;

                        const albumIds = new Set(existing.albumIds);
                        if (ownership.albumId) albumIds.add(ownership.albumId);
                        const playlistIds = new Set(existing.playlistIds);
                        if (ownership.playlistId) playlistIds.add(ownership.playlistId);

                        const nextEntry: OfflineEntry = {
                            ...existing,
                            albumIds: [...albumIds],
                            manual: Boolean(ownership.manual || existing.manual),
                            playlistIds: [...playlistIds],
                            song: { ...request.song, imageUrl: null },
                        };
                        nextManifest.entries[entryKey] = nextEntry;
                        return nextEntry;
                    },
                );
                if (entry) return entry;
            }
        }

        const replacing = reusableEntry && request.song.id;
        assertWindow(ownership.check, replacing);
        // Install alongside the current file. Keep the old path until the manifest commits.
        const suffix = reusableEntry ? '-' + randomUUID() : '';
        const relativeFileName = path.join(
            serverDirectory,
            `${hashPart(request.song.id)}${suffix}.${getExtension(request)}`,
        );
        const destinationPath = path.join(getOfflineRoot(), relativeFileName);
        await fs.mkdir(directory, { recursive: true });
        // Servers can replace the audio at a stable URL between library syncs.
        const response = await net.fetch(request.url, { cache: 'no-store', signal });
        if (!response.ok || !response.body) {
            throw new Error(`Download failed with HTTP ${response.status}`);
        }

        const checksum = expected ? createHash('sha256') : undefined;
        const progress = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                checksum?.update(chunk);
                onBytes?.(chunk.length);
                callback(null, chunk);
            },
        });
        await pipeline(
            Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
            progress,
            createWriteStream(temporaryPath),
            { signal },
        );
        const stat = await assertCompleteDownload(temporaryPath, request, response);
        if (checksum && checksum.digest('hex') !== expected)
            throw new Error('Replacement failed audio verification');
        await assertPlayableDownload(temporaryPath, request);
        signal?.throwIfAborted();
        assertWindow(ownership.check, replacing);
        await replaceFile(temporaryPath, destinationPath);
        staged = destinationPath;
        const verified = expected
            ? { hash: expected, stamp: await fileStamp(destinationPath) }
            : undefined;

        const entry = await updateManifest(async (manifest): Promise<OfflineEntry> => {
            signal?.throwIfAborted();
            assertWindow(ownership.check, replacing);
            const existing = manifest.entries[entryKey];
            const albumIds = new Set(existing?.albumIds ?? []);
            if (ownership.albumId) albumIds.add(ownership.albumId);
            const playlistIds = new Set(existing?.playlistIds ?? []);
            if (ownership.playlistId) playlistIds.add(ownership.playlistId);

            const nextEntry: OfflineEntry = {
                albumIds: [...albumIds],
                downloadedAt: new Date().toISOString(),
                fileName: relativeFileName,
                fingerprint: getFingerprint(request.song),
                manual: Boolean(ownership.manual || existing?.manual),
                playlistIds: [...playlistIds],
                size: stat.size,
                song: { ...request.song, imageUrl: null },
                verified,
            };
            manifest.entries[entryKey] = nextEntry;
            return nextEntry;
        });
        staged = undefined;
        if (reusableEntry) {
            const old = resolveEntryPath(reusableEntry.fileName);
            if (old && old !== destinationPath)
                await fs
                    .rm(old, { force: true })
                    .catch((error) => log.warn('Previous offline file still in use', { error }));
        }
        return entry;
    } catch (error) {
        await fs.rm(staged ?? temporaryPath, { force: true });
        if (!signal?.aborted) {
            log.error('Failed to download track for offline playback', {
                error,
                serverId: request.song._serverId,
                songId: request.song.id,
            });
        }
        throw error;
    } finally {
        releaseTrack();
    }
};

const runDownloads = async (
    task: OfflineDownloadTask,
    tracks: OfflineDownloadRequest[],
    ownership: Ownership,
): Promise<OfflineEntry[]> => {
    const entries: OfflineEntry[] = [];
    const job = activeJobs.get(task.id);
    let nextIndex = 0;

    if (!job) throw new Error('Download job is unavailable');
    task.state = 'downloading';
    emitTask(task, true);

    const worker = async () => {
        while (!job.cancelled) {
            const track = tracks[nextIndex];
            nextIndex += 1;
            if (!track) return;

            const release = await acquireDownloadSlot();
            if (job.cancelled) {
                release();
                return;
            }

            const controller = new AbortController();
            job.controllers.add(controller);
            let trackBytes = 0;
            try {
                const entry = await download(
                    track,
                    ownership,
                    (bytes) => {
                        trackBytes += bytes;
                        task.bytesDownloaded += bytes;
                        emitTask(task);
                    },
                    controller.signal,
                );
                entries.push(entry);
                task.completed += 1;
                task.completedSongIds.push(track.song.id);
            } catch (error) {
                task.bytesDownloaded = Math.max(0, task.bytesDownloaded - trackBytes);
                if (!job.cancelled) {
                    task.error ??= error instanceof Error ? error.message : 'Download failed';
                    task.failedSongIds.push(track.song.id);
                }
            } finally {
                job.controllers.delete(controller);
                release();
                if (task.completed < task.total) emitTask(task, true);
            }
        }
    };

    await Promise.all(Array.from({ length: Math.min(3, tracks.length) }, () => worker()));
    activeJobs.delete(task.id);

    if (job.cancelled) {
        task.state = 'cancelled';
    } else if (task.failedSongIds.length > 0) {
        task.state = 'error';
    } else {
        // The caller finalises the task after committing any collection membership.
        return entries;
    }
    emitTask(task, true);
    return entries;
};

const downloadBatch = async (request: OfflineBatchDownloadRequest): Promise<OfflineEntry[]> => {
    const tracks = [...new Map(request.tracks.map((track) => [track.song.id, track])).values()];
    const task = await createTask(request.item, tracks);

    const entries = await runDownloads(task, tracks, { manual: true });
    if (task.state === 'cancelled') throw new Error('Download cancelled');
    if (task.state === 'error') throw new Error(task.error || 'Download failed');
    await completeTask(task);
    return entries;
};

const cancelDownload = async (taskId: string): Promise<boolean> => {
    await ensureTasksLoaded();
    const task = downloadTasks.get(taskId);
    const job = activeJobs.get(taskId);
    if (!task || !job || (task.state !== 'downloading' && task.state !== 'queued')) return false;

    job.cancelled = true;
    task.state = 'cancelled';
    for (const controller of job.controllers) controller.abort();
    emitTask(task, true);
    return true;
};

const retryDownload = async (request: OfflineRetryRequest): Promise<OfflineEntry[]> => {
    await ensureTasksLoaded();
    const previous = downloadTasks.get(request.taskId);
    if (!previous) throw new Error('Download history item was not found');
    if (previous.historySaveFailed) {
        await completeTask(previous);
        return [];
    }

    const retryIds = new Set(
        previous.failedSongIds.length > 0
            ? previous.failedSongIds
            : previous.songIds.filter((songId) => !previous.completedSongIds.includes(songId)),
    );
    const tracks = request.tracks.filter((track) => retryIds.has(track.song.id));
    if (tracks.length === 0) return [];

    return downloadBatch({
        item: {
            ids: previous.itemIds,
            name: previous.name,
            serverId: previous.serverId,
            type: previous.itemType,
        },
        tracks,
    });
};

const clearDownloadHistory = async (): Promise<number> => {
    await ensureTasksLoaded();
    let removed = 0;
    for (const [taskId, task] of downloadTasks) {
        if (task.state === 'downloading' || task.state === 'queued') continue;
        downloadTasks.delete(taskId);
        lastTaskEmit.delete(taskId);
        removed += 1;
    }
    await persistDownloadTasks();
    return removed;
};

const remove = async (serverId: string, songId: string): Promise<boolean> => {
    return updateManifest(async (manifest) => {
        const key = getEntryKey(serverId, songId);
        const entry = manifest.entries[key];
        if (!entry) return false;

        const filePath = resolveEntryPath(entry.fileName);
        if (filePath) await fs.rm(filePath, { force: true });
        delete manifest.entries[key];
        return true;
    });
};

const removeCollection = async (
    serverId: string,
    collectionId: string,
    type: 'album' | 'playlist',
): Promise<number> => {
    return updateManifest(async (manifest) => {
        const key =
            type === 'album'
                ? getAlbumKey(serverId, collectionId)
                : getPlaylistKey(serverId, collectionId);
        const collections = type === 'album' ? manifest.albums : manifest.playlists;

        let removed = 0;
        for (const [entryKey, entry] of Object.entries(manifest.entries)) {
            const ownershipIds = type === 'album' ? entry.albumIds : entry.playlistIds;
            if (entry.song._serverId !== serverId || !ownershipIds.includes(collectionId)) {
                continue;
            }

            if (type === 'album') {
                entry.albumIds = entry.albumIds.filter((id) => id !== collectionId);
            } else {
                entry.playlistIds = entry.playlistIds.filter((id) => id !== collectionId);
            }
            if (!entry.manual && entry.albumIds.length === 0 && entry.playlistIds.length === 0) {
                const filePath = resolveEntryPath(entry.fileName);
                if (filePath) await fs.rm(filePath, { force: true });
                delete manifest.entries[entryKey];
                removed += 1;
            }
        }
        delete collections[key];
        return removed;
    });
};

const removeAlbum = (serverId: string, albumId: string) =>
    removeCollection(serverId, albumId, 'album');

const removePlaylist = (serverId: string, playlistId: string) =>
    removeCollection(serverId, playlistId, 'playlist');

const mergeSongIdsInServerOrder = (serverSongIds: string[], preservedSongIds: string[]) => {
    const mergedSongIds = new Set(serverSongIds);
    for (const songId of preservedSongIds) mergedSongIds.add(songId);
    return [...mergedSongIds];
};

const syncCollection = async (
    type: 'album' | 'playlist',
    collection: { automatic?: boolean; id: string; name: string; serverId: string },
    requestedTracks: OfflineDownloadRequest[],
    silent = false,
    preserveExisting = false,
    check?: AlbumCheck,
) => {
    const requestedTrackCount = requestedTracks.length;
    const tracks = [...new Map(requestedTracks.map((track) => [track.song.id, track])).values()];
    const songIds = tracks.map((track) => track.song.id);
    const manifest = await readManifestSnapshot();
    const collectionKey =
        type === 'album'
            ? getAlbumKey(collection.serverId, collection.id)
            : getPlaylistKey(collection.serverId, collection.id);
    const collections = type === 'album' ? manifest.albums : manifest.playlists;
    const existingCollection = collections[collectionKey];
    const automatic =
        type === 'album'
            ? (collection.automatic ?? (existingCollection as OfflineAlbum | undefined)?.automatic)
            : undefined;
    const existingTrackCount =
        type === 'playlist'
            ? ((existingCollection as OfflinePlaylist | undefined)?.trackCount ??
              existingCollection?.songIds.length ??
              0)
            : undefined;
    const expectedTrackCount =
        type === 'playlist'
            ? preserveExisting
                ? Math.max(existingTrackCount ?? 0, requestedTrackCount)
                : requestedTrackCount
            : undefined;
    const expectedSongIds = preserveExisting
        ? mergeSongIdsInServerOrder(songIds, existingCollection?.songIds ?? [])
        : songIds;
    if (
        type === 'album' &&
        collection.automatic === true &&
        tracks.length === 0 &&
        !existingCollection
    ) {
        throw new Error(`Automatic album scan returned no tracks for ${collection.name}`);
    }
    // Read one recording at a time on the first scan. Subsequent scans only stat unchanged files.
    const trackStates: {
        changed: boolean;
        metadataMatches: boolean;
        owned: boolean;
        track: OfflineDownloadRequest;
    }[] = [];
    for (const track of tracks) {
        assertWindow(check);
        const { song } = track;
        const entry = manifest.entries[getEntryKey(collection.serverId, song.id)];
        const validFile = entry ? await resolveValidEntryFile(entry) : null;
        const expected = check?.expected.get(song.id);
        const verified =
            expected && validFile && entry
                ? await fileDigest(validFile.filePath, entry.verified)
                : undefined;
        if (verified && verified.hash === expected) check?.verified.set(song.id, verified);
        trackStates.push({
            changed:
                !entry ||
                !validFile ||
                entry.fingerprint !== getFingerprint(song) ||
                verified?.hash !== expected,
            metadataMatches:
                Boolean(entry) &&
                (!verified || isDeepStrictEqual(verified, entry?.verified)) &&
                isDeepStrictEqual(entry?.song, { ...song, imageUrl: null }),
            owned: Boolean(
                entry &&
                (type === 'album'
                    ? entry.albumIds.includes(collection.id)
                    : entry.playlistIds.includes(collection.id)),
            ),
            track,
        });
    }
    assertWindow(check);
    const collectionMatches =
        existingCollection?.id === collection.id &&
        existingCollection.name === collection.name &&
        existingCollection.serverId === collection.serverId &&
        (type !== 'album' || (existingCollection as OfflineAlbum).automatic === automatic) &&
        (type !== 'playlist' ||
            (existingCollection as OfflinePlaylist).trackCount === expectedTrackCount) &&
        isDeepStrictEqual(existingCollection.songIds, expectedSongIds);

    if (
        collectionMatches &&
        trackStates.every((state) => !state.changed && state.metadataMatches && state.owned)
    ) {
        return {
            collection: existingCollection,
            downloaded: 0,
            removed: 0,
            removedSongIds: [],
            unchanged: tracks.length,
        };
    }

    const task = await createTask(
        {
            ids: [collection.id],
            name: collection.name,
            serverId: collection.serverId,
            type,
        },
        tracks,
        silent,
        type === 'album' && collection.automatic === true,
    );

    try {
        const job = activeJobs.get(task.id);
        if (job && check) job.scanId = check.scan.id;
        assertWindow(check);
        const changedTracks = trackStates.filter((item) => item.changed).map((item) => item.track);
        const unchangedTracks = trackStates
            .filter((item) => !item.changed)
            .map((item) => item.track);

        if (unchangedTracks.length > 0) {
            await updateManifest((nextManifest) => {
                for (const track of unchangedTracks) {
                    const entry =
                        nextManifest.entries[getEntryKey(collection.serverId, track.song.id)];
                    if (!entry) continue;
                    if (type === 'album') {
                        entry.albumIds = [...new Set([collection.id, ...entry.albumIds])];
                    } else {
                        entry.playlistIds = [...new Set([collection.id, ...entry.playlistIds])];
                    }
                    const verified = check?.verified.get(track.song.id);
                    if (
                        verified &&
                        entry.fileName ===
                            manifest.entries[getEntryKey(collection.serverId, track.song.id)]
                                ?.fileName
                    )
                        entry.verified = verified;
                    entry.song = { ...track.song, imageUrl: null };
                }
            });
            task.completed = unchangedTracks.length;
            task.completedSongIds.push(...unchangedTracks.map((track) => track.song.id));
            task.bytesDownloaded = unchangedTracks.reduce(
                (total, track) => total + Math.max(0, track.song.size || 0),
                0,
            );
            emitTask(task, true);
        }

        const downloadedEntries = await runDownloads(task, changedTracks, {
            albumId: type === 'album' ? collection.id : undefined,
            check,
            manual: false,
            playlistId: type === 'playlist' ? collection.id : undefined,
        });
        if (task.state === 'cancelled') throw new Error('Download cancelled');
        if (task.state === 'error') throw new Error(task.error || 'Download failed');

        let removed = 0;
        let removedSongIds: string[] = [];
        const syncedCollection = await updateManifest(async (nextManifest) => {
            const key =
                type === 'album'
                    ? getAlbumKey(collection.serverId, collection.id)
                    : getPlaylistKey(collection.serverId, collection.id);
            const collections = type === 'album' ? nextManifest.albums : nextManifest.playlists;
            const preservedSongIds = collections[key]?.songIds ?? [];
            const preservedTrackCount =
                type === 'playlist'
                    ? ((collections[key] as OfflinePlaylist | undefined)?.trackCount ??
                      preservedSongIds.length)
                    : undefined;
            const previousSongIds = new Set(preservedSongIds);
            const currentSongIds = new Set(songIds);
            removedSongIds = preserveExisting
                ? []
                : [...previousSongIds].filter((songId) => !currentSongIds.has(songId));

            assertWindow(check);
            for (const songId of removedSongIds) assertWindow(check, songId);
            for (const songId of removedSongIds) {
                const entryKey = getEntryKey(collection.serverId, songId);
                const entry = nextManifest.entries[entryKey];
                if (!entry) continue;

                if (type === 'album') {
                    entry.albumIds = entry.albumIds.filter((id) => id !== collection.id);
                } else {
                    entry.playlistIds = entry.playlistIds.filter((id) => id !== collection.id);
                }
                if (
                    !entry.manual &&
                    entry.albumIds.length === 0 &&
                    entry.playlistIds.length === 0
                ) {
                    const filePath = resolveEntryPath(entry.fileName);
                    if (filePath) await fs.rm(filePath, { force: true });
                    delete nextManifest.entries[entryKey];
                    removed += 1;
                }
            }

            const nextCollection = {
                ...collection,
                ...(type === 'album' && automatic !== undefined ? { automatic } : {}),
                ...(type === 'playlist'
                    ? {
                          trackCount: preserveExisting
                              ? Math.max(preservedTrackCount ?? 0, requestedTrackCount)
                              : requestedTrackCount,
                      }
                    : {}),
                songIds: preserveExisting
                    ? mergeSongIdsInServerOrder(songIds, preservedSongIds)
                    : songIds,
                syncedAt: new Date().toISOString(),
            };
            collections[key] = nextCollection;
            return nextCollection;
        });

        await completeTask(task);
        return {
            collection: syncedCollection,
            downloaded: downloadedEntries.length,
            removed,
            removedSongIds,
            unchanged: unchangedTracks.length,
        };
    } catch (error) {
        const job = activeJobs.get(task.id);
        if (job) {
            job.cancelled = true;
            for (const controller of job.controllers) controller.abort();
            activeJobs.delete(task.id);
        }
        if (task.state !== 'cancelled' && task.state !== 'error') {
            task.error = error instanceof Error ? error.message : 'Download failed';
            task.state = 'error';
        }
        emitTask(task, true);
        throw error;
    }
};

const syncAlbum = async (request: OfflineAlbumSyncRequest): Promise<OfflineAlbumSyncResult> => {
    const result = await syncCollection(
        'album',
        request.album,
        request.tracks,
        request.silent,
        request.preserveExisting,
    );
    return { ...result, album: result.collection as OfflineAlbum };
};

const syncPlaylist = async (
    request: OfflinePlaylistSyncRequest,
): Promise<OfflinePlaylistSyncResult> => {
    const result = await syncCollection(
        'playlist',
        request.playlist,
        request.tracks,
        request.silent,
        request.preserveExisting,
    );
    return { ...result, playlist: result.collection as OfflinePlaylist };
};

// Startup only reads the index and file attributes. Leave hashing and repairs to the window.
ipcMain.handle(
    'offline-inspect-downloads',
    async (_event, tracks: DownloadCheckTrack[], verification?: AutomaticScan['verification']) => {
        const { entries } = await readManifest();
        const directory = getOfflineRoot();
        const pending: string[] = [];
        const verified: string[] = [];
        for (const song of tracks) {
            if (activeScan) throw new Error('Scheduled download check started');
            const entry = entries[getEntryKey(song._serverId, song.id)];
            const file = entry && (await resolveValidEntryFile(entry, directory));
            if (!file || entry.fingerprint !== getFingerprint(song)) {
                pending.push(song.id);
                continue;
            }
            if (!verification || !entry.verified) continue;
            const expected = expectedAudioHash(verification.scope, verification.revision, song);
            if (!expected || entry.verified.stamp !== (await fileStamp(file.filePath))) continue;
            if (entry.verified.hash === expected) verified.push(song.id);
            else pending.push(song.id);
        }
        return { pending, verified };
    },
);

ipcMain.on('offline-automatic-window', (_event, id: string, protectedIds?: string[]) => {
    if (protectedIds) {
        activeScan = { id, protectedIds: new Set(protectedIds) };
    } else if (activeScan?.id === id) {
        activeScan = undefined;
        for (const [taskId, job] of activeJobs) if (job.scanId === id) void cancelDownload(taskId);
    }
});

ipcMain.handle(
    'offline-automatic-album',
    async (
        _event,
        scan: AutomaticScan,
        request: OfflineAlbumSyncRequest,
    ): Promise<AutomaticAlbumResult> => {
        const { album, tracks } = request;
        const check: AlbumCheck = { expected: new Map(), scan, verified: new Map() };
        assertWindow(check);
        const { verification } = scan;
        const reasons: NonNullable<AutomaticAlbumResult['reasons']> = [];
        for (const { song } of tracks) {
            if (!verification || verification.scope.serverId !== album.serverId) {
                reasons.push({ id: song.id, reason: 'catalogue-unavailable' });
                continue;
            }
            const hash = expectedAudioHash(
                verification.scope,
                verification.revision,
                song,
                (reason) => reasons.push({ id: song.id, reason }),
            );
            if (hash) check.expected.set(song.id, hash);
        }
        if (!tracks.length || tracks.some(({ song }) => song._serverId !== album.serverId))
            throw new Error('Incomplete automatic album inventory');
        try {
            const result = await syncCollection(
                'album',
                { ...album, automatic: true },
                tracks,
                true,
                false,
                check,
            );
            return {
                failed: false,
                pending: [],
                reasons,
                removedSongIds: result.removedSongIds,
                verified: [...check.expected.keys()],
            };
        } catch (error) {
            assertWindow(check);
            log.warn('Automatic album did not finish', { albumId: album.id, error });
            // A failed album may still have committed good tracks. Count them accurately.
            const snapshot = await readManifestSnapshot();
            const result: AutomaticAlbumResult = {
                failed: true,
                pending: [],
                removedSongIds: [],
                verified: [],
            };
            for (const { song } of tracks) {
                assertWindow(check);
                const entry = snapshot.entries[getEntryKey(album.serverId, song.id)];
                const file = entry && (await resolveValidEntryFile(entry));
                const expected = check.expected.get(song.id);
                if (!file || entry.fingerprint !== getFingerprint(song))
                    result.pending.push(song.id);
                else if (expected) {
                    const actual = await fileDigest(file.filePath, entry.verified);
                    if (actual.hash === expected) result.verified.push(song.id);
                    else result.pending.push(song.id);
                }
            }
            return result;
        }
    },
);

ipcMain.handle('offline-download', async (_event, request: OfflineDownloadRequest) => {
    const [entry] = await downloadBatch({
        item: {
            ids: [request.song.id],
            name: request.song.name,
            serverId: request.song._serverId,
            type: 'track',
        },
        tracks: [request],
    });
    return entry;
});
ipcMain.handle('offline-download-batch', (_event, request: OfflineBatchDownloadRequest) =>
    downloadBatch(request),
);
ipcMain.handle('offline-download-tasks', async (): Promise<OfflineDownloadTask[]> => {
    await ensureTasksLoaded();
    return [...downloadTasks.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
});
ipcMain.handle('offline-download-cancel', (_event, taskId: string) => cancelDownload(taskId));
ipcMain.handle('offline-download-retry', (_event, request: OfflineRetryRequest) =>
    retryDownload(request),
);
ipcMain.handle('offline-download-history-clear', () => clearDownloadHistory());
ipcMain.handle('offline-storage-get', () => getStorageInfo());
ipcMain.handle('offline-storage-select', async (): Promise<null | string> => {
    const result = await dialog.showOpenDialog({
        defaultPath: getOfflineRoot(),
        properties: ['openDirectory', 'createDirectory'],
        title: 'Choose offline download location',
    });
    return result.canceled ? null : result.filePaths[0] || null;
});
ipcMain.handle('offline-storage-set', (_event, directory: null | string) =>
    setStorageDirectory(directory),
);
ipcMain.handle('offline-list', async (): Promise<OfflineEntry[]> => {
    const manifest = await readManifest();
    const entries = await Promise.all(
        Object.values(manifest.entries).map(async (entry) => {
            return (await resolveValidEntryFile(entry)) ? entry : null;
        }),
    );
    return entries.filter((entry): entry is OfflineEntry => entry !== null);
});
ipcMain.handle('offline-playlist-list', async (): Promise<OfflinePlaylist[]> => {
    const manifest = await readManifest();
    return Object.values(manifest.playlists);
});
ipcMain.handle('offline-album-list', async (): Promise<OfflineAlbum[]> => {
    const manifest = await readManifest();
    return Object.values(manifest.albums).filter((album) => album.songIds.length > 0);
});
ipcMain.handle('offline-album-remove', (_event, serverId: string, albumId: string) =>
    removeAlbum(serverId, albumId),
);
ipcMain.handle('offline-album-sync', (_event, request: OfflineAlbumSyncRequest) =>
    syncAlbum(request),
);
ipcMain.handle('offline-playlist-remove', (_event, serverId: string, playlistId: string) =>
    removePlaylist(serverId, playlistId),
);
ipcMain.handle('offline-playlist-sync', (_event, request: OfflinePlaylistSyncRequest) =>
    syncPlaylist(request),
);
ipcMain.handle('offline-remove', (_event, serverId: string, songId: string) =>
    remove(serverId, songId),
);
ipcMain.handle(
    'offline-resolve',
    (_event, serverId: string, songId: string, readTrackGain?: boolean) =>
        resolveOfflineSource(serverId, songId, readTrackGain),
);
ipcMain.on('companion-pairing-status', (event) => {
    event.returnValue = pairingStatus();
});
ipcMain.handle('companion-review-code', (_event, code: unknown) => {
    const { fingerprint, url } = parseCompanionPairing(code);
    return { endpoint: url, fingerprint };
});
ipcMain.handle('companion-pair-player', (event, code: unknown, media: unknown) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)
        throw new Error('Open KatiesAmp Settings to pair.');
    return pairCompanion(code, media);
});
ipcMain.on('smart-fades-enabled', (event) => {
    event.returnValue = pairingStatus().paired;
});
ipcMain.handle('jellyfin-fade-sync', (event, ...args: Parameters<typeof syncJellyfinFades>) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)
        throw new Error('Invalid frame');
    return syncJellyfinFades(...args);
});
ipcMain.handle('smart-fade-recording', (_event, q: FadeRequest) =>
    resolveFade(q, async () => (await resolveOfflineSource(q.serverId, q.id))?.filePath),
);
