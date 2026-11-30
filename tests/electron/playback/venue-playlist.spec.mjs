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
        async change(timing, kind) {
            await expect.poll(() => current?.playback).toBe('playing');
            if (timing === 'now')
                await expect.poll(() => current?.collection).toBe('Automation Playlist');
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
        await monitor.change('now', 'album');
        await monitor.confirmed('playing');
        await expect(bar.getByText('Automation Track 1', { exact: true })).toBeVisible();
        await expect(bar.locator('.song-album')).toContainText('Automation Album');
    } finally {
        await monitor.close();
    }
});
