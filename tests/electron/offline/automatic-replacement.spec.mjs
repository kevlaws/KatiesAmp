import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

test.use({ appVersion: '1.22.2' });

test('@full automatic checks verify same-size replacements, keep good audio on failure and report to a paired monitor', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    test.setTimeout(140000);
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
    const monitor = createServer(async (req, res) => {
        let body = '';
        for await (const part of req) body += part;
        if (req.url === '/api/playlist-player/switches') report = JSON.parse(body).downloadHealth;
        res.setHeader('Content-Type', 'application/json');
        res.end('{"command":null}');
    });
    await new Promise((done) => monitor.listen(0, '127.0.0.1', done));
    try {
        await login(page);
        const deviceId = await page.evaluate(() => {
            const settings = JSON.parse(
                localStorage.getItem('store_settings') || '{"version":39,"state":{"general":{}}}',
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
                enabled: true,
                endTime: time(3 * 3600000),
                startTime: time(-1200000),
            };
            localStorage.setItem('store_settings', JSON.stringify(settings));
            return JSON.parse(localStorage.getItem('store_authentication')).state.deviceId;
        });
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
        await check({ current: 1, pending: 0, state: 'complete' });
        expect(await onDisk()).toBe(original);
        mockJellyfin.setSongDuration(id, 12, 880);
        const replacement = await serverHash();
        expect(replacement).not.toBe(original);
        setHash(replacement);
        mockJellyfin.setSongDuration(id, 12, 660);
        await check({ current: 0, pending: 1, state: 'retrying' });
        expect(await onDisk()).toBe(original);
        mockJellyfin.setSongDuration(id, 12, 880);
        const downloads = () =>
            state.requests.filter((req) => req.pathname.toLowerCase().endsWith('/download')).length;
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
        const album = await page.evaluate(async () => (await window.api.offline.listAlbums())[0]);
        expect(album.songIds).toHaveLength(6);
        expect(album.songIds).toContain(newId);
        expect(album.songIds).not.toContain('song-2');
        expect(downloads()).toBe(prior + 1);
        await check({ current: 1, pending: 0, state: 'complete' });
        expect(downloads()).toBe(prior + 1);
    } finally {
        monitor.closeAllConnections();
        monitor.close();
    }
});
