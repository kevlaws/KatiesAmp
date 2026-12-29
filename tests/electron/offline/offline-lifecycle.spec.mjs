import { parseFile } from 'music-metadata';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
    expect,
    getSongCell,
    launchKatiesAmp,
    login,
    navigateTo,
    packageVersion,
    test,
} from '../fixtures/katiesamp-test.mjs';

const tasks = (page) => page.evaluate(() => window.api.offline.listDownloadTasks());

const latestTask = async (page) => (await tasks(page)).at(-1);

const waitForTaskState = (page, state) =>
    expect.poll(async () => (await latestTask(page))?.state, { timeout: 20_000 }).toBe(state);

const waitForAlbumAvailableOffline = async (page) => {
    await waitForTaskState(page, 'complete');
    await expect
        .poll(() => page.evaluate(() => window.api.offline.list().then((items) => items.length)))
        .toBe(6);
    await expect
        .poll(() => page.evaluate(() => window.api.offline.listAlbums().then((items) => items[0])))
        .not.toBeUndefined();
    const heading = page.getByRole('heading', { level: 1, name: 'Automation Album' });
    await expect(
        heading.locator('..').getByRole('button', { name: 'Remove offline download' }),
    ).toBeVisible();
};

const downloadAlbum = async (page) => {
    await navigateTo(page, '/library/albums/album-1');
    const heading = page.getByRole('heading', { level: 1, name: 'Automation Album' });
    await expect(heading).toBeVisible({ timeout: 15_000 });
    await heading.locator('..').getByRole('button', { exact: true, name: 'Download' }).click();
};

const downloadSong = async (page, name = 'Automation Track 1') => {
    await navigateTo(page, '/library/songs');
    const song = getSongCell(page, name);
    await expect(song).toBeVisible({ timeout: 15_000 });
    await song.click({ button: 'right' });
    await page.getByText('Download for offline use', { exact: true }).click();
};

const downloadsPanel = (page) => page.getByRole('dialog', { name: 'Downloads' });

const openDownloads = async (page) => {
    await page.getByRole('button', { name: 'Downloads' }).click();
    await expect(downloadsPanel(page)).toBeVisible();
    return downloadsPanel(page);
};

const queueNames = async (page) => {
    const rows = await page.locator('#sidebar-queue [data-row-index]').allInnerTexts();
    return rows.flatMap((row) => row.match(/Automation Track \d+/)?.slice(0, 1) ?? []);
};

const seekActiveTrackNearEnd = (page, secondsFromEnd = 0.15) =>
    page.evaluate((offset) => {
        const active = [...document.querySelectorAll('audio')].find((audio) => !audio.paused);
        if (!active || !Number.isFinite(active.duration)) {
            throw new Error('No active audio element is available');
        }
        active.currentTime = Math.max(0, active.duration - offset);
    }, secondsFromEnd);

const resolveOfflineSong = (page, songId) =>
    page.evaluate(async (id) => {
        const entry = (await window.api.offline.list()).find((item) => item.song.id === id);
        return entry ? window.api.offline.resolve(entry.song._serverId, id) : null;
    }, songId);

const findPartFiles = async (rootDirectory) => {
    const directories = [rootDirectory];
    const partFiles = [];

    while (directories.length > 0) {
        const directory = directories.pop();
        let entries;
        try {
            entries = await fs.readdir(directory, { withFileTypes: true });
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            throw error;
        }

        for (const entry of entries) {
            const entryPath = path.join(directory, entry.name);
            if (entry.isDirectory()) directories.push(entryPath);
            else if (entry.name.endsWith('.part')) partFiles.push(entryPath);
        }
    }

    return partFiles;
};

test('@nightly displays live progress, supports cancellation, and retries the batch', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setAudioDelay(500);
    await login(page);
    await downloadAlbum(page);
    const panel = await openDownloads(page);

    await expect
        .poll(async () => {
            const task = await latestTask(page);
            return task && task.bytesDownloaded > 0 && task.bytesDownloaded < task.bytesTotal;
        })
        .toBe(true);
    await expect(page.getByText('Downloading for offline playback', { exact: true })).toHaveCount(
        0,
    );
    const activeDownloadsButton = page.getByRole('button', {
        name: 'Downloads, 1 active download',
    });
    await expect(activeDownloadsButton).toBeVisible();
    await expect
        .poll(() => activeDownloadsButton.evaluate((element) => getComputedStyle(element).overflow))
        .toBe('visible');
    await expect
        .poll(() =>
            activeDownloadsButton.evaluate(
                (element) => getComputedStyle(element, '::after').content,
            ),
        )
        .toBe('"1"');
    await expect(panel.getByRole('progressbar')).toBeVisible();
    await panel.getByRole('button', { name: 'Cancel' }).click();
    await waitForTaskState(page, 'cancelled');
    await expect(panel.getByText('cancelled', { exact: true })).toBeVisible();

    mockJellyfin.setAudioDelay(0);
    await panel.getByRole('button', { name: 'Retry' }).click();
    await waitForTaskState(page, 'complete');
    await expect(panel.getByText('complete', { exact: true })).toBeVisible();
    await expect(panel.getByRole('progressbar', { exact: true, name: '100%' })).toBeVisible();
    await expect(page.getByText('6 items are available offline', { exact: true })).toBeVisible();
});

test('@nightly exposes a failed download and successfully retries it', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setFailedDownloadIds(['song-2']);
    await login(page);
    await downloadAlbum(page);
    await waitForTaskState(page, 'error');
    await expect(page.getByText(/Download failed with HTTP 503/)).toBeVisible();
    const panel = await openDownloads(page);

    await expect(panel.getByText('error', { exact: true })).toBeVisible();
    await expect(panel.getByText(/Download failed with HTTP 503/)).toBeVisible();
    mockJellyfin.setFailedDownloadIds([]);
    await panel.getByRole('button', { name: 'Retry' }).click();
    await waitForTaskState(page, 'complete');
});

test('@nightly accepts and publishes a structurally valid MP3 download', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setMp3AudioIds(['song-1']);
    await login(page);
    await downloadSong(page);
    await waitForTaskState(page, 'complete');

    const source = await resolveOfflineSong(page, 'song-1');
    expect(source).not.toBeNull();
    expect(path.extname(source.filePath)).toBe('.mp3');

    const metadata = await parseFile(source.filePath, { duration: true, skipCovers: true });
    expect(metadata.format.container).toBe('MPEG');
    expect(metadata.format.codec).toContain('Layer 3');
    expect(metadata.format.sampleRate).toBe(44_100);
    expect(metadata.format.numberOfChannels).toBe(2);
    expect(metadata.format.duration).toBeGreaterThanOrEqual(12);
});

test('@nightly discards an interrupted response and publishes only a successful retry', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setInterruptedDownloadIds(['song-1']);
    await login(page);
    const storageDirectory = await page.evaluate(() =>
        window.api.offline.getStorageInfo().then((info) => info.defaultDirectory),
    );

    await downloadSong(page);
    await waitForTaskState(page, 'error');
    await expect
        .poll(() =>
            page.evaluate(() =>
                window.api.offline
                    .list()
                    .then((entries) => entries.some((entry) => entry.song.id === 'song-1')),
            ),
        )
        .toBe(false);
    expect(await findPartFiles(storageDirectory)).toEqual([]);

    const panel = await openDownloads(page);
    await expect(panel.getByText('error', { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Retry' }).click();
    await waitForTaskState(page, 'complete');

    const source = await resolveOfflineSong(page, 'song-1');
    expect(source).not.toBeNull();
    expect((await fs.stat(source.filePath)).size).toBeGreaterThan(0);
    expect(await findPartFiles(storageDirectory)).toEqual([]);
});

test('@nightly safely coalesces overlapping downloads of the same track', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    mockJellyfin.setAudioDelay(50);
    const downloadPath = '/Items/song-1/Download';
    const requestCountBefore = mockJellyfin.state.requests.filter(
        (request) => request.pathname.toLowerCase() === downloadPath.toLowerCase(),
    ).length;

    const results = await page.evaluate(
        async ({ downloadUrl }) => {
            const track = {
                song: {
                    _serverId: 'offline-race-server',
                    album: 'Offline Race Album',
                    albumId: 'offline-race-source-album',
                    artists: ['Automation Artist'],
                    bitRate: 128_000,
                    codec: 'pcm_s16le',
                    container: 'wav',
                    duration: 12_000,
                    id: 'song-1',
                    imageUrl: null,
                    name: 'Automation Track 1',
                    sampleRate: 8_000,
                    size: 192_044,
                    updatedAt: '2026-01-01T00:00:00.000Z',
                },
                url: downloadUrl,
            };

            return Promise.all([
                window.api.offline.syncAlbum({
                    album: {
                        id: 'offline-race-album-a',
                        name: 'Offline Race Album A',
                        serverId: 'offline-race-server',
                    },
                    tracks: [track],
                }),
                window.api.offline.syncAlbum({
                    album: {
                        id: 'offline-race-album-b',
                        name: 'Offline Race Album B',
                        serverId: 'offline-race-server',
                    },
                    tracks: [track],
                }),
            ]);
        },
        { downloadUrl: `${mockJellyfin.url}${downloadPath}` },
    );

    expect(results).toHaveLength(2);
    expect(
        mockJellyfin.state.requests.filter(
            (request) => request.pathname.toLowerCase() === downloadPath.toLowerCase(),
        ).length - requestCountBefore,
    ).toBe(1);

    const state = await page.evaluate(async () => {
        const entries = (await window.api.offline.list()).filter(
            (entry) => entry.song._serverId === 'offline-race-server',
        );
        const albums = (await window.api.offline.listAlbums()).filter(
            (album) => album.serverId === 'offline-race-server',
        );
        const tasks = (await window.api.offline.listDownloadTasks()).filter(
            (task) => task.serverId === 'offline-race-server',
        );
        const source = await window.api.offline.resolve('offline-race-server', 'song-1');
        return { albums, entries, source, tasks };
    });

    expect(state.entries).toHaveLength(1);
    expect(state.entries[0].albumIds.sort()).toEqual([
        'offline-race-album-a',
        'offline-race-album-b',
    ]);
    expect(state.albums.map((album) => album.id).sort()).toEqual([
        'offline-race-album-a',
        'offline-race-album-b',
    ]);
    expect(state.tasks).toHaveLength(2);
    expect(state.tasks.every((task) => task.state === 'complete' && task.error === null)).toBe(
        true,
    );
    expect(state.source).not.toBeNull();

    const downloadedFile = await fs.stat(state.source.filePath);
    expect(downloadedFile.size).toBeGreaterThan(0);
    const siblingFiles = await fs.readdir(path.dirname(state.source.filePath));
    expect(siblingFiles.filter((name) => name.endsWith('.part'))).toEqual([]);
});

// Only intercept completed history writes in this disposable Electron process. The audio and
// manifest writes are real, as are the player's quit and restart paths.
const interceptCompletionWrite = (electronApp, mode) =>
    electronApp.evaluate(({ app }, behaviour) => {
        const fs = process.getBuiltinModule('fs').promises;
        const path = process.getBuiltinModule('path');
        const target = path.join(app.getPath('userData'), 'offline-jobs.json.tmp');
        const write = fs.writeFile;
        fs.writeFile = async (file, data, ...args) => {
            if (file === target && JSON.parse(data)[0]?.state === 'complete') {
                globalThis.historyWriteStarted = true;
                if (behaviour === 'unwritable') {
                    globalThis.restoreHistoryWrites = () => {
                        fs.writeFile = write;
                    };
                    throw new Error('Simulated read-only history');
                }
                fs.writeFile = write;
                if (behaviour === 'fail') throw new Error('Simulated history write failure');
                await new Promise((resolve) => {
                    if (behaviour === 'quit') app.once('will-quit', () => setImmediate(resolve));
                });
            }
            return write(file, data, ...args);
        };
    }, mode);

const startHistoryTest = async (electronApp) => {
    const firstPage = await electronApp.firstWindow();
    await firstPage.evaluate(
        (version) => localStorage.setItem('version', JSON.stringify(version)),
        packageVersion,
    );
    await login(firstPage);
    await downloadSong(firstPage);
    return firstPage;
};

const waitForHistoryWrite = (electronApp) =>
    expect.poll(() => electronApp.evaluate(() => globalThis.historyWriteStarted)).toBe(true);

const checkRestoredHistory = async (mockJellyfin, userDataDirectory) => {
    const history = JSON.parse(
        await fs.readFile(path.join(userDataDirectory, 'offline-jobs.json'), 'utf8'),
    );
    expect(history[0]).toMatchObject({ completed: 1, state: 'complete', total: 1 });
    const restartedApp = await launchKatiesAmp({ mockJellyfin, userDataDirectory });
    try {
        const restartedPage = await restartedApp.firstWindow();
        await expect(restartedPage.getByRole('button', { name: 'Downloads' })).toBeVisible({
            timeout: 20_000,
        });
        const panel = await openDownloads(restartedPage);
        await expect(panel.getByText('Automation Track 1', { exact: true })).toBeVisible();
        await expect(panel.getByText('complete', { exact: true })).toBeVisible();
        await expect(panel.getByRole('button', { name: 'Retry' })).toHaveCount(0);
        mockJellyfin.setAvailable(false);
        const source = await resolveOfflineSong(restartedPage, 'song-1');
        expect(source).not.toBeNull();
        await restartedPage.evaluate(async (url) => {
            const audio = new Audio(url);
            audio.muted = true;
            try {
                await audio.play();
                await new Promise((resolve) =>
                    audio.addEventListener('timeupdate', resolve, { once: true }),
                );
                if (!audio.currentTime) throw new Error('Offline playback did not advance');
            } finally {
                audio.pause();
            }
        }, source.url);
        await expect(
            restartedPage.getByText('1 item is available offline', { exact: true }),
        ).toHaveCount(0);
        expect(
            mockJellyfin.state.requests.filter(
                (request) =>
                    request.method === 'GET' &&
                    request.pathname.toLowerCase().endsWith('/download'),
            ),
        ).toHaveLength(1);
    } finally {
        await restartedApp.close().catch(() => {});
    }
};

test('@nightly restores completed download history after an application restart', async ({
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    const page = await startHistoryTest(electronApp);
    await waitForTaskState(page, 'complete');
    await electronApp.close();
    await checkRestoredHistory(mockJellyfin, userDataDirectory);
});

test('@full saves download history when quitting during a slow completion write', async ({
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    await interceptCompletionWrite(electronApp, 'quit');
    const page = await startHistoryTest(electronApp);
    await waitForHistoryWrite(electronApp);
    expect((await latestTask(page)).state).toBe('downloading');
    await electronApp.close();
    await checkRestoredHistory(mockJellyfin, userDataDirectory);
});

test('@nightly a stuck download history write cannot block quit indefinitely', async ({
    electronApp,
}) => {
    await interceptCompletionWrite(electronApp, 'stall');
    await startHistoryTest(electronApp);
    await waitForHistoryWrite(electronApp);
    const child = electronApp.process();
    await electronApp.evaluate(({ app }) => {
        setImmediate(() => app.quit());
    });
    await expect.poll(() => child.exitCode, { timeout: 10_000 }).toBe(0);
});

test('@nightly retries a failed completion save without another download', async ({
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    await interceptCompletionWrite(electronApp, 'fail');
    const page = await startHistoryTest(electronApp);
    await waitForHistoryWrite(electronApp);
    await waitForTaskState(page, 'complete');
    await electronApp.close();
    await checkRestoredHistory(mockJellyfin, userDataDirectory);
});

test('@nightly retries only the history when storage becomes writable again', async ({
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    await interceptCompletionWrite(electronApp, 'unwritable');
    const page = await startHistoryTest(electronApp);
    await waitForTaskState(page, 'error');
    const panel = await openDownloads(page);
    await expect(
        panel.getByText('Music saved, but download history could not be saved'),
    ).toBeVisible();
    expect(await resolveOfflineSong(page, 'song-1')).not.toBeNull();
    await electronApp.evaluate(() => globalThis.restoreHistoryWrites());
    mockJellyfin.setAvailable(false);
    await panel.getByRole('button', { name: 'Retry' }).click();
    await waitForTaskState(page, 'complete');
    await expect(panel.getByText('complete', { exact: true })).toBeVisible();
    mockJellyfin.setAvailable(true);
    await electronApp.close();
    await checkRestoredHistory(mockJellyfin, userDataDirectory);
});

test('@nightly a genuinely interrupted download stays retryable after restart', async ({
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    mockJellyfin.setAudioDelay(1000);
    const page = await startHistoryTest(electronApp);
    await expect.poll(async () => (await latestTask(page))?.bytesDownloaded).toBeGreaterThan(0);
    await electronApp.close();
    mockJellyfin.setAudioDelay(0);
    const restarted = await launchKatiesAmp({ mockJellyfin, userDataDirectory });
    try {
        const reopened = await restarted.firstWindow();
        const panel = await openDownloads(reopened);
        await expect(panel.getByText('Download interrupted when KatiesAmp closed')).toBeVisible();
        expect(await resolveOfflineSong(reopened, 'song-1')).toBeNull();
        await panel.getByRole('button', { name: 'Retry' }).click();
        await waitForTaskState(reopened, 'complete');
        await expect(panel.getByText('complete', { exact: true })).toBeVisible();
        expect(await resolveOfflineSong(reopened, 'song-1')).not.toBeNull();
    } finally {
        await restarted.close().catch(() => {});
    }
});

test('@nightly plays a downloaded track after the server becomes unavailable', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    await downloadSong(page);
    await waitForTaskState(page, 'complete');

    mockJellyfin.setAvailable(false);
    const song = getSongCell(page, 'Automation Track 1');
    await song.dblclick();

    await expect(
        page.locator('.media-player').getByText('Automation Track 1', { exact: true }),
    ).toBeVisible();
    await expect
        .poll(() =>
            page.evaluate(() =>
                [...document.querySelectorAll('audio')].some((audio) =>
                    audio.currentSrc.startsWith('feishin-offline:'),
                ),
            ),
        )
        .toBe(true);
});

test('@smoke refreshes revised offline audio at the same URL while the app stays open', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.state.cacheDownloads = true;
    await login(page);
    await downloadAlbum(page);
    await expect
        .poll(() =>
            page.evaluate(async () => (await window.api.offline.listAlbums())[0]?.songIds.length),
        )
        .toBe(6);

    const source = await resolveOfflineSong(page, 'song-1');
    const original = await fs.readFile(source.filePath);
    mockJellyfin.setSongDuration('song-1', 7);
    mockJellyfin.updateSong('song-1', { NormalizationGain: -2.5 });
    const response = await fetch(`${mockJellyfin.url}/Items/song-1/Download`);
    expect(response.ok).toBe(true);
    const revised = Buffer.from(await response.arrayBuffer());
    expect(original.equals(revised)).toBe(false);

    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect
        .poll(
            () =>
                page.evaluate(async () => {
                    const entries = await window.api.offline.list();
                    return entries.find((entry) => entry.song.id === 'song-1')?.song.gain?.track;
                }),
            { timeout: 20_000 },
        )
        .toBe(-2.5);
    mockJellyfin.setAvailable(false);
    const offline = await resolveOfflineSong(page, 'song-1');
    expect((await fs.readFile(offline.filePath)).equals(revised)).toBe(true);
});

test('@nightly treats an unchanged managed album sync as a no-op', async ({ page }) => {
    await login(page);
    await downloadAlbum(page);
    await waitForAlbumAvailableOffline(page);

    const storageDirectory = await page.evaluate(() =>
        window.api.offline.getStorageInfo().then((info) => info.defaultDirectory),
    );
    const manifestPath = path.join(storageDirectory, 'manifest.json');
    const manifestBefore = await fs.readFile(manifestPath, 'utf8');
    const taskIdsBefore = (await tasks(page)).map((task) => task.id);

    const sync = await page.evaluate(async () => {
        const [album] = await window.api.offline.listAlbums();
        const entries = await window.api.offline.list();
        const entriesById = new Map(entries.map((entry) => [entry.song.id, entry]));
        let progressEvents = 0;
        const unsubscribe = window.api.offline.onDownloadProgress(() => {
            progressEvents += 1;
        });

        try {
            const result = await window.api.offline.syncAlbum({
                album,
                silent: true,
                tracks: album.songIds.map((songId) => ({
                    song: entriesById.get(songId).song,
                    url: 'http://127.0.0.1/unchanged-sync-must-not-download',
                })),
            });
            return { progressEvents, result };
        } finally {
            unsubscribe();
        }
    });

    expect(sync.progressEvents).toBe(0);
    expect(sync.result).toMatchObject({ downloaded: 0, removed: 0, unchanged: 6 });
    expect((await tasks(page)).map((task) => task.id)).toEqual(taskIdsBefore);
    expect(await fs.readFile(manifestPath, 'utf8')).toBe(manifestBefore);
});

test('@nightly restores a managed offline track when its local file is missing', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    await downloadAlbum(page);
    await waitForAlbumAvailableOffline(page);

    const source = await resolveOfflineSong(page, 'song-1');
    expect(source).not.toBeNull();
    await fs.rm(source.filePath);
    await expect.poll(() => resolveOfflineSong(page, 'song-1')).toBeNull();

    const downloadsBeforeSync = mockJellyfin.state.requests.filter((request) =>
        request.pathname.toLowerCase().includes('/items/song-1/download'),
    ).length;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));

    await expect
        .poll(
            () =>
                mockJellyfin.state.requests.filter((request) =>
                    request.pathname.toLowerCase().includes('/items/song-1/download'),
                ).length,
            { timeout: 20_000 },
        )
        .toBeGreaterThan(downloadsBeforeSync);
    await waitForTaskState(page, 'complete');
    await expect.poll(() => resolveOfflineSong(page, 'song-1')).not.toBeNull();
});

test('@nightly rejects and restores a truncated managed offline track', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    await downloadAlbum(page);
    await waitForAlbumAvailableOffline(page);

    const source = await resolveOfflineSong(page, 'song-1');
    expect(source).not.toBeNull();
    const completeFile = await fs.stat(source.filePath);
    await fs.truncate(source.filePath, Math.max(1, Math.floor(completeFile.size / 4)));

    await expect.poll(() => resolveOfflineSong(page, 'song-1')).toBeNull();
    await expect
        .poll(() =>
            page.evaluate(() =>
                window.api.offline
                    .list()
                    .then((entries) => entries.some((entry) => entry.song.id === 'song-1')),
            ),
        )
        .toBe(false);

    const downloadsBeforeSync = mockJellyfin.state.requests.filter((request) =>
        request.pathname.toLowerCase().includes('/items/song-1/download'),
    ).length;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));

    await expect
        .poll(
            () =>
                mockJellyfin.state.requests.filter((request) =>
                    request.pathname.toLowerCase().includes('/items/song-1/download'),
                ).length,
            { timeout: 20_000 },
        )
        .toBeGreaterThan(downloadsBeforeSync);
    await waitForTaskState(page, 'complete');
    await expect.poll(() => resolveOfflineSong(page, 'song-1')).not.toBeNull();

    const restoredSource = await resolveOfflineSong(page, 'song-1');
    expect((await fs.stat(restoredSource.filePath)).size).toBe(completeFile.size);
});

test('@nightly refuses to publish a download whose bytes do not match the source size', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);

    const result = await page.evaluate(
        async ({ downloadUrl }) => {
            try {
                await window.api.offline.syncAlbum({
                    album: {
                        id: 'offline-size-check-album',
                        name: 'Offline Size Check Album',
                        serverId: 'offline-size-check-server',
                    },
                    tracks: [
                        {
                            song: {
                                _serverId: 'offline-size-check-server',
                                album: 'Offline Size Check Album',
                                albumId: 'offline-size-check-album',
                                artists: ['Automation Artist'],
                                bitRate: 128_000,
                                codec: 'pcm_s16le',
                                container: 'wav',
                                duration: 12_000,
                                id: 'offline-size-check-song',
                                imageUrl: null,
                                name: 'Incomplete Automation Track',
                                sampleRate: 8_000,
                                size: 192_045,
                                updatedAt: '2026-01-01T00:00:00.000Z',
                            },
                            url: downloadUrl,
                        },
                    ],
                });
                return { error: null };
            } catch (error) {
                return { error: error instanceof Error ? error.message : String(error) };
            }
        },
        { downloadUrl: `${mockJellyfin.url}/Items/song-1/Download` },
    );

    expect(result.error).toContain('Offline download size mismatch');
    await expect
        .poll(() =>
            page.evaluate(() =>
                window.api.offline.resolve('offline-size-check-server', 'offline-size-check-song'),
            ),
        )
        .toBeNull();
});

test('@nightly refuses to publish an unreadable audio download', async ({ mockJellyfin, page }) => {
    await login(page);
    mockJellyfin.setCorruptDownloadIds(['song-1']);

    const result = await page.evaluate(
        async ({ downloadUrl }) => {
            try {
                await window.api.offline.syncAlbum({
                    album: {
                        id: 'offline-audio-check-album',
                        name: 'Offline Audio Check Album',
                        serverId: 'offline-audio-check-server',
                    },
                    tracks: [
                        {
                            song: {
                                _serverId: 'offline-audio-check-server',
                                album: 'Offline Audio Check Album',
                                albumId: 'offline-audio-check-album',
                                artists: ['Automation Artist'],
                                bitRate: 128_000,
                                codec: 'pcm_s16le',
                                container: 'wav',
                                duration: 12_000,
                                id: 'offline-audio-check-song',
                                imageUrl: null,
                                name: 'Unreadable Automation Track',
                                sampleRate: 8_000,
                                size: 192_044,
                                updatedAt: '2026-01-01T00:00:00.000Z',
                            },
                            url: downloadUrl,
                        },
                    ],
                });
                return { error: null };
            } catch (error) {
                return { error: error instanceof Error ? error.message : String(error) };
            }
        },
        { downloadUrl: `${mockJellyfin.url}/Items/song-1/Download` },
    );

    expect(result.error).toContain('Offline download audio validation failed');
    await expect
        .poll(() =>
            page.evaluate(() =>
                window.api.offline.resolve(
                    'offline-audio-check-server',
                    'offline-audio-check-song',
                ),
            ),
        )
        .toBeNull();
});

test('@nightly refuses a same-size non-audio download declared as WAV', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    mockJellyfin.setUnsupportedDownloadIds(['song-1']);

    const result = await page.evaluate(
        async ({ downloadUrl }) => {
            try {
                await window.api.offline.syncAlbum({
                    album: {
                        id: 'offline-unsupported-check-album',
                        name: 'Offline Unsupported Check Album',
                        serverId: 'offline-unsupported-check-server',
                    },
                    tracks: [
                        {
                            song: {
                                _serverId: 'offline-unsupported-check-server',
                                album: 'Offline Unsupported Check Album',
                                albumId: 'offline-unsupported-check-album',
                                artists: ['Automation Artist'],
                                bitRate: 128_000,
                                codec: 'pcm_s16le',
                                container: 'wav',
                                duration: 12_000,
                                id: 'offline-unsupported-check-song',
                                imageUrl: null,
                                name: 'Unsupported Automation Track',
                                sampleRate: 8_000,
                                size: 192_044,
                                updatedAt: '2026-01-01T00:00:00.000Z',
                            },
                            url: downloadUrl,
                        },
                    ],
                });
                return { error: null };
            } catch (error) {
                return { error: error instanceof Error ? error.message : String(error) };
            }
        },
        { downloadUrl: `${mockJellyfin.url}/Items/song-1/Download` },
    );

    expect(result.error).toContain('Offline download audio validation failed');
    await expect
        .poll(() =>
            page.evaluate(() =>
                window.api.offline.resolve(
                    'offline-unsupported-check-server',
                    'offline-unsupported-check-song',
                ),
            ),
        )
        .toBeNull();
});

test('@nightly keeps silent album maintenance out of visible download status', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    await downloadAlbum(page);
    await waitForAlbumAvailableOffline(page);

    const sidebarAlbum = page
        .locator('#left-sidebar')
        .getByText('Automation Album', { exact: true })
        .locator('xpath=ancestor::a[1]');
    await expect(sidebarAlbum.getByRole('img', { name: 'Available offline' })).toBeVisible();

    const downloadsBeforeSync = mockJellyfin.state.requests.filter((request) =>
        request.pathname.toLowerCase().includes('/items/song-1/download'),
    ).length;
    mockJellyfin.setAudioDelay(1_000);
    mockJellyfin.updateSong('song-1', { DateCreated: '2026-02-01T00:00:00.000Z' });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));

    await expect
        .poll(
            () =>
                mockJellyfin.state.requests.filter((request) =>
                    request.pathname.toLowerCase().includes('/items/song-1/download'),
                ).length,
            { timeout: 20_000 },
        )
        .toBeGreaterThan(downloadsBeforeSync);
    await expect(sidebarAlbum.getByRole('img', { name: 'Available offline' })).toBeVisible();
    await expect(sidebarAlbum.locator('[aria-label^="Downloading "]')).toHaveCount(0);
    await expect(page.getByRole('button', { exact: true, name: 'Downloads' })).toBeVisible();

    await waitForTaskState(page, 'complete');
    mockJellyfin.setAudioDelay(0);
});

test('@nightly defers album maintenance during playback and resumes it once paused', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    await downloadAlbum(page);
    await waitForAlbumAvailableOffline(page);

    await navigateTo(page, '/library/songs');
    const song = getSongCell(page, 'Automation Track 1');
    await expect(song).toBeVisible({ timeout: 15_000 });
    await song.dblclick();

    const playerBar = page.locator('.media-player');
    const pauseButton = playerBar.getByRole('button', { name: 'Pause' });
    await expect(pauseButton).toBeVisible({ timeout: 10_000 });
    await expect
        .poll(() =>
            page.evaluate(() =>
                [...document.querySelectorAll('audio')].some((audio) => !audio.paused),
            ),
        )
        .toBe(true);

    const songDownloadCount = () =>
        mockJellyfin.state.requests.filter((request) =>
            request.pathname.toLowerCase().includes('/items/song-1/download'),
        ).length;
    const downloadsBeforeSync = songDownloadCount();

    mockJellyfin.updateSong('song-1', { DateCreated: '2026-02-01T00:00:00.000Z' });
    await page.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('focus'));
    });
    await page.waitForTimeout(1_000);
    expect(songDownloadCount()).toBe(downloadsBeforeSync);

    await pauseButton.click();
    await expect(playerBar.getByRole('button', { name: 'Play' })).toBeVisible();
    await expect.poll(songDownloadCount, { timeout: 20_000 }).toBe(downloadsBeforeSync + 1);
    await expect
        .poll(
            () =>
                page.evaluate(() =>
                    window.api.offline
                        .list()
                        .then(
                            (items) =>
                                items.find((item) => item.song.id === 'song-1')?.song.createdAt,
                        ),
                ),
            { timeout: 20_000 },
        )
        .toBe('2026-02-01T00:00:00.000Z');
    await page.waitForTimeout(500);
    expect(songDownloadCount()).toBe(downloadsBeforeSync + 1);
});

test('@nightly synchronizes playlist removals and changed server metadata', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    await navigateTo(page, '/playlists');
    const playlist = page.getByText('Automation Playlist', { exact: true }).first();
    await expect(playlist).toBeVisible({ timeout: 15_000 });
    await playlist.click({ button: 'right' });
    await page.getByText('Keep playlist available offline', { exact: true }).click();
    await waitForTaskState(page, 'complete');
    await expect
        .poll(() => page.evaluate(() => window.api.offline.list().then((items) => items.length)))
        .toBe(6);

    await playlist.click();
    const heading = page.getByRole('heading', { level: 1, name: 'Automation Playlist' });
    await expect(heading).toBeVisible();

    const downloadsBeforeMetadataChange = mockJellyfin.state.requests.filter((request) =>
        request.pathname.toLowerCase().includes('/items/song-1/download'),
    ).length;
    mockJellyfin.setPlaylistSongIds(['song-1', 'song-2']);
    mockJellyfin.updateSong('song-1', {
        DateCreated: '2026-02-01T00:00:00.000Z',
        Name: 'Automation Track 1 Updated',
    });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));

    await expect
        .poll(() => page.evaluate(() => window.api.offline.list().then((items) => items.length)), {
            timeout: 20_000,
        })
        .toBe(2);
    await expect
        .poll(
            () =>
                mockJellyfin.state.requests.filter((request) =>
                    request.pathname.toLowerCase().includes('/items/song-1/download'),
                ).length,
        )
        .toBeGreaterThan(downloadsBeforeMetadataChange);
    const managedPlaylist = await page.evaluate(() =>
        window.api.offline.listPlaylists().then((items) => items[0]),
    );
    expect(managedPlaylist.songIds).toEqual(['song-1', 'song-2']);
});

test('@nightly defers a server-deleted download removal until playback is paused', async ({
    mockJellyfin,
    page,
}) => {
    await login(page);
    await downloadAlbum(page);
    await waitForTaskState(page, 'complete');
    await expect
        .poll(() => page.evaluate(() => window.api.offline.list().then((items) => items.length)))
        .toBe(6);

    await navigateTo(page, '/library/songs');
    const firstSong = getSongCell(page, 'Automation Track 1');
    await expect(firstSong).toBeVisible({ timeout: 15_000 });
    await firstSong.dblclick();
    await page.getByRole('button', { name: 'View queue' }).click();
    await expect.poll(() => queueNames(page)).toContain('Automation Track 2');

    mockJellyfin.removeSong('song-2');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));

    await page.waitForTimeout(1_000);
    await expect
        .poll(() => page.evaluate(() => window.api.offline.list().then((items) => items.length)))
        .toBe(6);
    await expect.poll(() => queueNames(page)).toContain('Automation Track 2');
    await expect(
        page.locator('.media-player').getByText('Automation Track 1', { exact: true }),
    ).toBeVisible();

    const playerBar = page.locator('.media-player');
    await playerBar.getByRole('button', { name: 'Pause' }).click();
    await expect(playerBar.getByRole('button', { name: 'Play' })).toBeVisible();

    await expect
        .poll(() => page.evaluate(() => window.api.offline.list().then((items) => items.length)), {
            timeout: 20_000,
        })
        .toBe(5);
    await expect.poll(() => queueNames(page)).not.toContain('Automation Track 2');
    await expect(
        page.locator('.media-player').getByText('Automation Track 1', { exact: true }),
    ).toBeVisible();

    await playerBar.getByRole('button', { name: 'Play' }).click();
    await seekActiveTrackNearEnd(page);
    await expect(
        page.locator('.media-player').getByText('Automation Track 3', { exact: true }),
    ).toBeVisible({ timeout: 10_000 });
});
