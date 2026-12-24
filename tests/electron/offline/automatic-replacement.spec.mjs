import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

test.use({ appVersion: '1.22.3' });

async function withPairedPlayer({ electronApp, mockJellyfin, page }, run) {
    const { state } = mockJellyfin;
    const id = 'a'.repeat(32);
    state.fadeUserId = '1'.repeat(32);
    mockJellyfin.updateSong('song-1', { Id: id });
    mockJellyfin.setSongDuration(id, 12, 440);
    const url = mockJellyfin.url + '/Items/' + id + '/Download';
    const serverHash = async () => digest(new Uint8Array(await (await fetch(url)).arrayBuffer()));
    const original = await serverHash();
    const setHash = (hash) => {
        state.fadeResponse = {
            byHash: {
                [hash]: { duration: 12, intro: [-20], size: 192044, tail: [-25], version: 1 },
            },
            items: [{ hash, id, protectIntro: false, stamp: hash }],
            revision: hash,
            userId: state.fadeUserId,
            version: 1,
        };
    };
    setHash(original);
    let report;
    let connection;
    let issues;
    const monitor = createServer(async (req, res) => {
        let downloadIssueRequest;
        let body = '';
        for await (const part of req) body += part;
        if (req.url === '/api/playlist-player/switches') {
            const { downloadHealth: incoming, downloadIssues } = JSON.parse(body);
            // Match Venue Monitor's rule for completed reports, including on restart.
            if (incoming && !(incoming.state === 'complete' && incoming.pending !== 0)) {
                report = incoming;
                if (downloadIssues?.checkedAt === incoming.checkedAt) {
                    if (downloadIssues.tracks) issues = downloadIssues;
                    else if (issues?.checkedAt !== incoming.checkedAt)
                        downloadIssueRequest = { checkedAt: incoming.checkedAt, offset: 0 };
                }
            }
            await connection;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ command: null, downloadIssueRequest }));
    });
    await new Promise((done) => monitor.listen(0, '127.0.0.1', done));
    try {
        await login(page);
        const configure = (startMinutes, enabled = true) =>
            page.evaluate(
                ({ enabled, startMinutes }) => {
                    const settings = JSON.parse(
                        localStorage.getItem('store_settings') ||
                            '{"version":39,"state":{"general":{}}}',
                    );
                    settings.state.general ??= {};
                    const time = (ms) => {
                        const d = new Date(Date.now() + ms);
                        return (
                            String(d.getHours()).padStart(2, '0') +
                            ':' +
                            String(d.getMinutes()).padStart(2, '0')
                        );
                    };
                    settings.state.general.automaticAlbumDownloads = {
                        enabled,
                        endTime: time(3 * 3600000),
                        startTime: time(startMinutes * 60000),
                    };
                    localStorage.setItem('store_settings', JSON.stringify(settings));
                    return JSON.parse(localStorage.getItem('store_authentication')).state.deviceId;
                },
                { enabled, startMinutes },
            );
        const deviceId = await configure(-20);
        const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'));
        await writeFile(
            join(profile, 'venue-monitor.json'),
            JSON.stringify({
                deviceId,
                origin: 'http://127.0.0.1:' + monitor.address().port,
                token: 'b'.repeat(43),
                userId: state.fadeUserId,
            }),
        );
        await page.clock.install();
        const check = async (expected, minutes) => {
            const since = report?.checkedAt ?? 0;
            if (minutes) await page.clock.fastForward(minutes * 60000);
            else await page.reload();
            await expect
                .poll(() => (report?.checkedAt > since ? report : null), { timeout: 23000 })
                .toMatchObject({ total: 6, unverified: 5, ...expected });
        };
        const onDisk = async () => {
            const file = await page.evaluate(async (songId) => {
                const entry = (await window.api.offline.list()).find((e) => e.song.id === songId);
                return (await window.api.offline.resolve(entry.song._serverId, songId)).filePath;
            }, id);
            return digest(await readFile(file));
        };
        const downloads = () =>
            state.requests.filter((req) => req.pathname.toLowerCase().endsWith('/download')).length;
        await check({ current: 1, overnightUnverified: 5, pending: 0, state: 'complete' });
        expect(await onDisk()).toBe(original);
        await run({
            check,
            configure,
            downloads,
            holdConnection: () => {
                const { promise, resolve } = Promise.withResolvers();
                connection = promise;
                return resolve;
            },
            id,
            issues: () => issues,
            onDisk,
            original,
            profile,
            report: () => report,
            serverHash,
            setHash,
            state,
        });
    } finally {
        monitor.closeAllConnections();
        monitor.close();
    }
}

test('@full a paired startup checks saved tracks without downloading or interrupting playback', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    test.setTimeout(100000);
    mockJellyfin.setSongDuration('song-6', 75);
    await electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true),
    );
    await withPairedPlayer(
        { electronApp, mockJellyfin, page },
        async ({
            check,
            configure,
            downloads,
            holdConnection,
            issues,
            onDisk,
            original,
            profile,
            report,
            setHash,
            state,
        }) => {
            await configure(60);
            mockJellyfin.updateSong('song-2', { Id: 'c'.repeat(32) });
            mockJellyfin.setSongDuration('c'.repeat(32), 12, 550);
            const manifest = () => readFile(join(profile, 'offline', 'manifest.json'), 'utf8');
            const before = await manifest();
            const count = downloads();
            const tasks = () => page.evaluate(() => window.api.offline.listDownloadTasks());
            const originalTasks = await tasks();
            const connect = holdConnection();
            await page.reload();
            await navigateTo(page, '/library/songs');
            await getSongCell(page, 'Automation Track 6').dblclick();
            const playing = () =>
                page.evaluate(() => {
                    const audio = [...document.querySelectorAll('audio')].find(
                        (a) => !a.paused && a.currentSrc.includes('offline:'),
                    );
                    return (
                        audio && {
                            src: audio.currentSrc,
                            time: audio.currentTime,
                            volume: audio.volume,
                        }
                    );
                });
            // Establish a baseline after the player's normal play fade, before connecting.
            await expect.poll(async () => (await playing())?.time).toBeGreaterThan(2);
            const initial = await playing();
            expect(initial.src).toContain('offline:');
            expect(initial.volume).toBeGreaterThan(0);
            await page.evaluate(() => {
                const audio = [...document.querySelectorAll('audio')].find(
                    (a) => !a.paused && a.currentSrc.includes('offline:'),
                );
                window.startupPlaybackEvents = [];
                for (const event of ['pause', 'seeking', 'waiting', 'emptied', 'volumechange']) {
                    audio.addEventListener(event, () => window.startupPlaybackEvents.push(event));
                }
            });
            connect();
            await expect
                .poll(() => report(), { timeout: 20000 })
                .toMatchObject({
                    current: 1,
                    overnightUnverified: 4,
                    pending: 1,
                    state: 'deferred',
                    total: 6,
                    unverified: 4,
                });
            await expect.poll(() => issues()?.checkedAt).toBe(report().checkedAt);
            expect(issues().tracks).toEqual(
                [3, 4, 5, 6].map((index) => ({
                    album: 'Automation Album',
                    artist: 'Automation Artist',
                    reason: 'track-not-indexed',
                    title: 'Automation Track ' + index,
                })),
            );
            const after = await playing();
            expect(after.src).toBe(initial.src);
            expect(after.time).toBeGreaterThan(initial.time);
            expect(after.volume).toBeCloseTo(initial.volume, 4);
            expect(await page.evaluate(() => window.startupPlaybackEvents)).toEqual([]);
            await expect(page.locator('.media-player')).toContainText('Automation Track 6');

            // A changed server hash is pending. A stale catalogue cannot prove a match.
            setHash('d'.repeat(64));
            await check({ current: 0, pending: 2, state: 'deferred', unverified: 4 });
            state.fadeUnavailable = true;
            await check({ current: 0, pending: 1, state: 'deferred', unverified: 5 });
            await configure(60, false);
            await check({ current: 0, pending: 0, state: 'disabled', total: 0, unverified: 0 });
            expect(downloads()).toBe(count);
            expect(await manifest()).toEqual(before);
            expect(await onDisk()).toBe(original);
            expect(await tasks()).toEqual(originalTasks);
        },
    );
});

test('@full a scheduled download takes priority over a slow startup report', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    test.setTimeout(80000);
    await withPairedPlayer(
        { electronApp, mockJellyfin, page },
        async ({ configure, downloads, report }) => {
            await configure(60);
            mockJellyfin.updateSong('song-2', { Id: 'c'.repeat(32) });
            mockJellyfin.setSongDuration('c'.repeat(32), 12, 550);
            const before = downloads();
            let blocked = false;
            const release = Promise.withResolvers();
            await page.route(
                (url) =>
                    url.searchParams.get('IncludeItemTypes') === 'MusicAlbum' &&
                    url.searchParams.get('Limit') === '200',
                async (route) => {
                    blocked = true;
                    await release.promise;
                    await route.fulfill({ json: { Items: [], TotalRecordCount: 0 } });
                },
                { times: 1 },
            );
            try {
                await page.reload();
                await expect
                    .poll(() => blocked && report()?.state, { timeout: 20000 })
                    .toBe('checking');
                expect(downloads()).toBe(before);
                // Move past the device's start delay without waiting for the startup response.
                await page.clock.fastForward(80 * 60000);
                await expect
                    .poll(() => report(), { timeout: 23000 })
                    .toMatchObject({
                        current: 1,
                        pending: 0,
                        state: 'complete',
                        total: 6,
                        unverified: 5,
                    });
                expect(downloads()).toBe(before + 1);
            } finally {
                release.resolve();
            }
            const scheduled = report();
            // Wait for a new poll after the late response before comparing the result.
            await expect.poll(report).not.toBe(scheduled);
            expect(report()).toEqual(scheduled);
            expect(downloads()).toBe(before + 1);
        },
    );
});

test('@full automatic checks verify same-size replacements, keep good audio on failure and report to a paired monitor', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    test.setTimeout(140000);
    await withPairedPlayer(
        { electronApp, mockJellyfin, page },
        async ({ check, downloads, id, onDisk, original, serverHash, setHash, state }) => {
            mockJellyfin.setSongDuration(id, 12, 880);
            const replacement = await serverHash();
            expect(replacement).not.toBe(original);
            setHash(replacement);
            mockJellyfin.setSongDuration(id, 12, 660);
            await check({ current: 0, pending: 1, state: 'retrying' });
            expect(await onDisk()).toBe(original);
            mockJellyfin.setSongDuration(id, 12, 880);
            const before = downloads();
            await navigateTo(page, '/library/songs');
            await getSongCell(page, 'Automation Track 1').dblclick();
            const pause = page.locator('.media-player').getByRole('button', { name: 'Pause' });
            await expect(pause).toBeVisible();
            const position = () =>
                page.evaluate(
                    () =>
                        [...document.querySelectorAll('audio')].find(
                            (a) => !a.paused && a.currentSrc.startsWith('feishin-offline:'),
                        )?.currentTime ?? 0,
                );
            await expect.poll(position).toBeGreaterThan(0);
            const playing = await position();
            await check({ current: 0, pending: 1, state: 'retrying' }, 5);
            expect(await position()).toBeGreaterThan(playing);
            expect(await onDisk()).toBe(original);
            expect(downloads()).toBe(before);
            await pause.click();
            mockJellyfin.setInterruptedDownloadIds([id]);
            await check({ current: 0, pending: 1, state: 'retrying' }, 15);
            expect(await onDisk()).toBe(original);
            expect(downloads()).toBe(before + 1);
            await check({ current: 1, pending: 0, state: 'complete' }, 30);
            expect(await onDisk()).toBe(replacement);
            expect(downloads()).toBe(before + 2);
            mockJellyfin.setFailedDownloadIds([id]);
            await check({ current: 1, pending: 0, state: 'complete' });
            expect(downloads()).toBe(before + 2);
            state.fadeUnavailable = true;
            await check({ current: 0, pending: 0, state: 'retrying', unverified: 6 });
            expect(await onDisk()).toBe(replacement);

            // A new server ID must replace just that entry, even when the album count stays the same.
            state.fadeUnavailable = false;
            const newId = 'b'.repeat(32);
            mockJellyfin.updateSong('song-2', { Id: newId });
            mockJellyfin.setSongDuration(newId, 12, 550);
            const prior = downloads();
            await check({ current: 1, pending: 0, state: 'complete' }, 5);
            const album = await page.evaluate(
                async () => (await window.api.offline.listAlbums())[0],
            );
            expect(album.songIds).toHaveLength(6);
            expect(album.songIds).toContain(newId);
            expect(album.songIds).not.toContain('song-2');
            expect(downloads()).toBe(prior + 1);
            await check({ current: 1, pending: 0, state: 'complete' });
            expect(downloads()).toBe(prior + 1);
        },
    );
});
