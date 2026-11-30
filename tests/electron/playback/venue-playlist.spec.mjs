import { chromium } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

async function localMonitor({ deviceId }) {
    let current, pending, receipt;
    const server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const poll = JSON.parse(body);
        current = poll.current;
        receipt = poll.receipt || receipt;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ command: pending || null }));
        pending = null;
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        async change(timing, kind, playback = 'playing', collection) {
            await expect.poll(() => current?.playback).toBe(playback);
            if (collection) await expect.poll(() => current?.collection).toBe(collection);
            pending = {
                ...current,
                id: 'switch-' + timing,
                kind,
                name: 'Automation ' + (kind === 'playlist' ? 'Playlist' : 'Album'),
                remainingMs: 15000,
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

test('@full changes the venue playlist after this track and immediately', async ({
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
        await writeFile(join(profile, 'venue-monitor.json'), JSON.stringify(monitor.pairing));
        await page.reload();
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
        await page.evaluate(() => {
            const analyser = window.__katiesAmpAudioAutomation.dsp.outputAnalyser;
            const samples = new Float32Array(analyser.fftSize);
            const levels = [];
            const timer = setInterval(() => {
                const audio = [...document.querySelectorAll('audio')].find(
                    (item) => !item.paused && item.currentSrc.includes('/song-3/'),
                );
                if (!audio) return;
                analyser.getFloatTimeDomainData(samples);
                const rms = Math.sqrt(
                    samples.reduce((sum, value) => sum + value * value, 0) / samples.length,
                );
                levels.push({ rms, volume: audio.volume });
            }, 40);
            window.finishVenueFadeProbe = () => {
                clearInterval(timer);
                return levels;
            };
        });
        await monitor.change('now', 'album', 'playing', 'Automation Playlist');
        await monitor.confirmed('playing');
        await expect(bar.getByText('Automation Track 1', { exact: true })).toBeVisible();
        await expect(bar.locator('.song-album')).toContainText('Automation Album');
        const levels = await page.evaluate(() => window.finishVenueFadeProbe());
        const baseline = levels.findLast(({ volume }) => volume >= before * 0.99)?.rms;
        expect(baseline).toBeGreaterThan(0);
        const middle = levels.findIndex(
            ({ rms, volume }) =>
                volume < before * 0.8 && rms < baseline * 0.8 && rms > baseline * 0.25,
        );
        expect(middle).toBeGreaterThanOrEqual(0);
        expect(levels.slice(middle + 1).some(({ rms }) => rms < baseline * 0.2)).toBe(true);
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

test('@full a local pause cancels a fading switch and a fresh switch from pause starts playback', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setSongDuration('song-6', 60);
    mockJellyfin.setSongDuration('song-3', 60);
    mockJellyfin.setPlaylistSongIds(['song-3', 'song-4']);
    await login(page);
    const deviceId = await page.evaluate(
        () => JSON.parse(localStorage.getItem('store_authentication')).state.deviceId,
    );
    const monitor = await localMonitor({ deviceId });
    try {
        const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'));
        await writeFile(join(profile, 'venue-monitor.json'), JSON.stringify(monitor.pairing));
        await page.reload();
        await navigateTo(page, '/library/album-artists/artist-1');
        await getSongCell(page, 'Automation Track 6').dblclick();
        const bar = page.locator('.media-player');
        await expect.poll(() => activeVolume(page, 'song-6')).toBeGreaterThan(0);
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
        await bar.getByRole('button', { name: 'Pause', exact: true }).click();
        await monitor.confirmed('failed');
        await expect(bar.getByText('Automation Track 6', { exact: true })).toBeVisible();
        await monitor.change('now', 'playlist', 'paused');
        await monitor.confirmed('playing');
        await expect.poll(() => activeVolume(page, 'song-3')).toBeCloseTo(before, 3);
    } finally {
        await monitor.close();
    }
});
