import { chromium } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    expect,
    getSongCell,
    login,
    navigateTo,
    openPlaybackSettings,
    test,
} from '../fixtures/katiesamp-test.mjs';

test.use({ appVersion: '1.22.0' });

async function localMonitor({ deviceId }) {
    let current, pending, receipt;
    let commandId = 0;
    const server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const poll = JSON.parse(body);
        current = poll.current;
        if (poll.receipt?.id === String(commandId)) receipt = poll.receipt;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ command: pending || null }));
        pending = null;
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        async change(timing, kind, playback = 'playing', collection, remainingMs = 15000) {
            await expect.poll(() => current?.playback).toBe(playback);
            if (collection) await expect.poll(() => current?.collection).toBe(collection);
            pending = {
                ...current,
                id: String(++commandId),
                kind,
                name: 'Automation ' + (kind === 'playlist' ? 'Playlist' : 'Album'),
                remainingMs,
                target: kind + '-1',
                timing,
            };
            receipt = null;
        },
        close: () =>
            new Promise((resolve) => {
                server.close(resolve);
                server.closeAllConnections();
            }),
        async confirmed(status) {
            // The player polls every 3s. A long fade can take another 7s to acknowledge
            // once collected, so check delivery separately from the 10s receipt budget.
            await expect.poll(() => pending, { timeout: 5000 }).toBeNull();
            await expect.poll(() => receipt?.status).toBe(status);
        },
        pairing: {
            deviceId,
            origin: 'http://127.0.0.1:' + server.address().port,
            token: 'a'.repeat(43),
            userId: 'test-user',
        },
    };
}

test('@full stable changes the venue playlist after this track and immediately', async ({
    electronApp,
    mockJellyfin,
    page,
    userDataDirectory,
}) => {
    test.setTimeout(150000);
    mockJellyfin.setSongDuration('song-1', 75);
    mockJellyfin.setSongDuration('song-6', 55);
    mockJellyfin.setSongDuration('song-3', 75);
    mockJellyfin.setPlaylistSongIds(['song-3', 'song-4']);
    await login(page);
    const deviceId = await page.evaluate(
        () => JSON.parse(localStorage.getItem('store_authentication')).state.deviceId,
    );
    const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'));
    expect(profile.toLowerCase()).toContain(userDataDirectory.toLowerCase());
    const setup = process.env.KATIESAMP_MONITOR_TEST_DRIVER
        ? (await import(pathToFileURL(process.env.KATIESAMP_MONITOR_TEST_DRIVER).href))
              .startPhoneMonitor
        : localMonitor;
    const monitor = await setup({ chromium, deviceId, testInfo: test.info(), userDataDirectory });
    try {
        if (monitor.pairingFile) {
            await electronApp.evaluate(({ dialog }, path) => {
                dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
                dialog.showMessageBox = async () => ({ response: 1 });
            }, monitor.pairingFile);
            await openPlaybackSettings(page);
            await page.getByRole('button', { name: 'Import pairing file' }).click();
            await expect(page.getByText(/Connected. Venue Monitor/)).toBeVisible();
        } else {
            await writeFile(join(profile, 'venue-monitor.json'), JSON.stringify(monitor.pairing));
            await page.reload();
        }
        await navigateTo(page, '/library/album-artists/artist-1');
        await getSongCell(page, 'Automation Track 6').dblclick();
        const bar = page.locator('.media-player');
        await expect(bar.getByText('Automation Track 6', { exact: true })).toBeVisible();
        await monitor.change('after', 'playlist');
        await monitor.confirmed('queued');
        await expect(bar.getByText('Automation Track 6', { exact: true })).toBeVisible();
        // Let the active track reach its ordinary playback boundary.
        await expect(bar.getByText('Automation Track 3', { exact: true })).toBeVisible({
            timeout: 65000,
        });
        await expect(bar.locator('.song-album')).toContainText('Automation Playlist');
        await expect.poll(() => activeVolume(page, 'song-3')).toBeGreaterThan(0);
        const before = await activeVolume(page, 'song-3');
        await startFadeProbe(page, 'song-3', 'song-1');
        await monitor.change('now', 'album', 'playing', 'Automation Playlist');
        await monitor.confirmed('playing');
        await expect(bar.getByText('Automation Track 1', { exact: true })).toBeVisible({
            timeout: 26000,
        });
        await expect(bar.locator('.song-album')).toContainText('Automation Album');
        const levels = await page.evaluate(() => window.finishVenueFadeProbe());
        const overlap = levels.filter(({ incoming, outgoing }) => incoming > 0 && outgoing > 0);
        expect(overlap.at(-1)?.elapsed).toBeGreaterThan(20);
        expect(overlap.at(-1)?.elapsed).toBeLessThan(22);
        // The equal-power switch gives each deck half its element volume at midpoint
        // after the player's logarithmic volume conversion.
        const middle = overlap.find(({ elapsed }) => elapsed >= 10.5);
        expect(middle?.incoming / before).toBeCloseTo(0.5, 1);
        expect(middle?.outgoing / before).toBeCloseTo(0.5, 1);
        expect(levels.every(({ incoming, outgoing }) => incoming > 0 || outgoing > 0)).toBe(true);
        expect(levels.every(({ rms }) => rms > 0)).toBe(true);
        expect(
            await page.evaluate(
                () =>
                    [...document.querySelectorAll('audio')].find(
                        (audio) => !audio.paused && audio.currentSrc.includes('/song-1/'),
                    )?.currentTime,
            ),
        ).toBeGreaterThan(20);
        await expect.poll(() => activeVolume(page, 'song-1')).toBeCloseTo(before, 3);
    } finally {
        await monitor.close();
    }
});

function activeVolume(page, songId) {
    return page.evaluate(
        (id) =>
            [...document.querySelectorAll('audio')].find(
                (audio) =>
                    !audio.paused &&
                    audio.currentTime > 1.5 &&
                    audio.currentSrc.includes('/' + id + '/'),
            )?.volume ?? 0,
        songId,
    );
}

async function pairLocalMonitor(electronApp, page, player) {
    const deviceId = await page.evaluate(
        () => JSON.parse(localStorage.getItem('store_authentication')).state.deviceId,
    );
    await page.evaluate(async (settings) => {
        const database = await new Promise((resolve, reject) => {
            const request = indexedDB.open('keyval-store');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        try {
            await new Promise((resolve, reject) => {
                const tx = database.transaction('keyval', 'readwrite');
                tx.objectStore('keyval').put(
                    JSON.stringify({ state: { player: settings }, version: 3 }),
                    'player-store',
                );
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
        } finally {
            database.close();
        }
    }, player);
    const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'));
    const monitor = await localMonitor({ deviceId });
    try {
        await writeFile(join(profile, 'venue-monitor.json'), JSON.stringify(monitor.pairing));
        await page.reload();
        await navigateTo(page, '/library/album-artists/artist-1');
        await getSongCell(page, 'Automation Track 6').dblclick();
        await expect.poll(() => activeVolume(page, 'song-6')).toBeGreaterThan(0);
        return monitor;
    } catch (error) {
        await monitor.close();
        throw error;
    }
}

function startFadeProbe(page, outgoingId, incomingId) {
    return page.evaluate(
        ([from, to]) => {
            const analyser = window.__katiesAmpAudioAutomation.dsp.outputAnalyser;
            const samples = new Float32Array(analyser.fftSize);
            const levels = [];
            const timer = setInterval(() => {
                const slots = [...document.querySelectorAll('audio')].filter(
                    (audio) => !audio.paused,
                );
                const outgoing = slots.find((audio) => audio.currentSrc.includes('/' + from + '/'));
                const incoming = slots.find((audio) => audio.currentSrc.includes('/' + to + '/'));
                analyser.getFloatTimeDomainData(samples);
                levels.push({
                    elapsed: incoming?.currentTime ?? 0,
                    incoming: incoming?.volume ?? 0,
                    outgoing: outgoing?.volume ?? 0,
                    rms: Math.sqrt(
                        samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length,
                    ),
                });
            }, 20);
            window.finishVenueFadeProbe = () => {
                clearInterval(timer);
                return levels;
            };
        },
        [outgoingId, incomingId],
    );
}

for (const mode of ['crossfade', 'gapless']) {
    test(
        '@full Switch now waits for the new source and honours ' + mode + ' mode',
        async ({ electronApp, mockJellyfin, page }) => {
            mockJellyfin.setSongDuration('song-6', 60);
            mockJellyfin.setSongDuration('song-3', 60);
            mockJellyfin.setPlaylistSongIds(['song-3', 'song-4']);
            await login(page);
            const monitor = await pairLocalMonitor(electronApp, page, {
                crossfadeDuration: 3,
                crossfadeStyle: 'linear',
                transitionType: mode,
            });
            const before = await activeVolume(page, 'song-6');
            let release,
                requested = false;
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            await page.route(
                /\/(audio|items)\/song-3\/(stream|universal|download)/i,
                async (route) => {
                    requested = true;
                    await gate;
                    await route.continue();
                },
            );
            try {
                await monitor.change('now', 'playlist');
                await expect.poll(() => requested).toBe(true);
                const position = () =>
                    page.evaluate(
                        () =>
                            [...document.querySelectorAll('audio')].find(
                                (audio) => !audio.paused && audio.currentSrc.includes('/song-6/'),
                            )?.currentTime ?? 0,
                    );
                const start = await position();
                await expect.poll(position).toBeGreaterThan(start + 1);
                expect(await activeVolume(page, 'song-6')).toBeCloseTo(before, 4);
                await startFadeProbe(page, 'song-6', 'song-3');
                if (mode === 'gapless') {
                    // A buffered source can report readiness again between play() and the
                    // first frame. Reproduce that ordering without relying on network jitter.
                    await page.evaluate(() => {
                        const incoming = [...document.querySelectorAll('audio')].find((audio) =>
                            audio.currentSrc.includes('/song-3/'),
                        );
                        const play = incoming.play.bind(incoming);
                        incoming.play = () => {
                            incoming.play = play;
                            const started = play();
                            incoming.dispatchEvent(new Event('canplay'));
                            return started;
                        };
                    });
                }
                release();
                await monitor.confirmed('playing');
                await expect(
                    page.locator('.media-player').getByText('Automation Track 3', { exact: true }),
                ).toBeVisible();
                const levels = await page.evaluate(() => window.finishVenueFadeProbe());
                expect(levels.every(({ incoming, outgoing }) => incoming > 0 || outgoing > 0)).toBe(
                    true,
                );
                const overlap = levels.filter(
                    ({ incoming, outgoing }) => incoming > 0 && outgoing > 0,
                );
                if (mode === 'crossfade') {
                    expect(overlap.at(-1)?.elapsed).toBeGreaterThan(2.8);
                    expect(overlap.at(-1)?.elapsed).toBeLessThan(3.2);
                    const middle = overlap.find(({ elapsed }) => elapsed >= 1.5);
                    expect(middle?.incoming / before).toBeCloseTo(0.25, 1);
                    expect(middle?.outgoing / before).toBeCloseTo(0.25, 1);
                } else {
                    expect(overlap.at(-1)?.elapsed ?? 0).toBeLessThan(0.15);
                }
            } finally {
                release();
                await monitor.close();
            }
        },
    );
}

test('@full an unavailable incoming track leaves the current playlist playing', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setSongDuration('song-6', 60);
    mockJellyfin.setPlaylistSongIds(['song-3']);
    await login(page);
    const monitor = await pairLocalMonitor(electronApp, page, { crossfadeDuration: 3 });
    try {
        const before = await activeVolume(page, 'song-6');
        await page.route(/\/(audio|items)\/song-3\/(stream|universal|download)/i, (route) =>
            route.abort(),
        );
        await monitor.change('now', 'playlist', 'playing', undefined, 4500);
        await monitor.confirmed('failed');
        await expect(
            page.locator('.media-player').getByText('Automation Track 6', { exact: true }),
        ).toBeVisible();
        expect(await activeVolume(page, 'song-6')).toBeCloseTo(before, 4);
        expect(await activeVolume(page, 'song-3')).toBe(0);
    } finally {
        await monitor.close();
    }
});

test('@full a local pause cancels a fading switch and a fresh switch from pause starts playback', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setSongDuration('song-6', 60);
    mockJellyfin.setSongDuration('song-3', 60);
    mockJellyfin.setPlaylistSongIds(['song-3', 'song-4']);
    await login(page);
    const monitor = await pairLocalMonitor(electronApp, page, { crossfadeDuration: 6 });
    try {
        const bar = page.locator('.media-player');
        const before = await activeVolume(page, 'song-6');
        await monitor.change('now', 'playlist');
        await page.waitForFunction(
            (initial) =>
                [...document.querySelectorAll('audio')].some(
                    (audio) =>
                        !audio.paused &&
                        audio.currentSrc.includes('/song-6/') &&
                        audio.volume < initial * 0.8,
                ),
            before,
        );
        await bar.getByRole('button', { exact: true, name: 'Pause' }).click();
        await monitor.confirmed('failed');
        await expect(bar.getByText('Automation Track 6', { exact: true })).toBeVisible();
        await monitor.change('now', 'playlist', 'paused');
        await monitor.confirmed('playing');
        await expect.poll(() => activeVolume(page, 'song-3')).toBeCloseTo(before, 3);
    } finally {
        await monitor.close();
    }
});
