import { createHash } from 'node:crypto';

import {
    expect,
    launchKatiesAmp,
    login,
    navigateTo,
    packageVersion,
    test,
} from '../fixtures/katiesamp-test.mjs';

test('@full Jellyfin discovers Smart Fades without a pairing code and refreshes on demand', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    const state = mockJellyfin.state;
    const id = 'a'.repeat(32);
    const hash = 'b'.repeat(64);
    state.fadeUserId = '1'.repeat(32);
    state.fadeResponse = {
        byHash: { [hash]: { duration: 60, intro: [-20], size: 100, tail: [-20], version: 1 } },
        items: [{ hash, id, protectIntro: true, stamp: 'd'.repeat(64) }],
        revision: 'c'.repeat(64),
        userId: state.fadeUserId,
        version: 1,
    };
    await login(page);
    await expect.poll(() => state.fadeHeaders?.authenticated).toBe(true);
    await navigateTo(page, '/settings');
    const dialog = page.getByRole('dialog', { name: 'Administrator access' });
    for (const name of ['Administrator password', 'Confirm administrator password'])
        await dialog.getByRole('textbox', { exact: true, name }).fill('jellyfin-fixture-only');
    await dialog.getByRole('button', { name: 'Set password and continue' }).click();
    await page.getByRole('tab', { name: 'Playback' }).click();
    await expect(page.getByText('Smart Fades via Jellyfin')).toBeVisible();
    await expect(page.getByLabel('Companion pairing code')).toHaveCount(0);
    await expect(page.getByText(/1 track analysed/)).toBeVisible();
    state.fadeUnavailable = true;
    await page.getByRole('button', { exact: true, name: 'Sync now' }).click();
    await expect(page.getByText(/1 track analysed · Using cached data/)).toBeVisible();
    state.fadeUnavailable = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByText(/1 track analysed · Synced/)).toBeVisible();
    const original = state.fadeResponse.revision;
    state.fadeResponse = {
        ...state.fadeResponse,
        baseRevision: original,
        byHash: {},
        items: [],
        revision: 'e'.repeat(64),
    };
    const serverId = await page.evaluate(
        () => JSON.parse(localStorage.getItem('store_authentication')).state.currentServer.id,
    );
    await electronApp.evaluate(({ BrowserWindow }, serverId) => {
        BrowserWindow.getAllWindows()[0].webContents.send('offline-download-progress', {
            completed: 1,
            id: 'fixture',
            name: 'Fixture',
            serverId,
            state: 'complete',
            total: 1,
            updatedAt: new Date().toISOString(),
        });
    }, serverId);
    await expect(page.getByText(/0 tracks analysed/)).toBeVisible({ timeout: 12_000 });
    expect(state.fadeHeaders.etag).toBe('"' + original + '"');
});

test('@full Smart Fades restores Protect Intro and a matching download after an offline desktop restart', async ({
    appVersion,
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    test.setTimeout(90_000);
    const { state } = mockJellyfin;
    const url = mockJellyfin.url + '/Items/song-1/Download';
    const fixture = await fetch(url);
    expect(fixture.ok).toBe(true);
    const hash = createHash('sha256')
        .update(new Uint8Array(await fixture.arrayBuffer()))
        .digest('hex');
    const id = 'a'.repeat(32);
    state.fadeUserId = '1'.repeat(32);
    const items = [{ hash, id, protectIntro: true, stamp: 'd'.repeat(64) }];
    const byHash = {
        [hash]: { duration: 12, intro: [-20], size: 192044, tail: [-25], version: 1 },
    };
    // Exercise a full catalogue on disk while only downloading one generated fixture.
    const edge = Array(280).fill(-24.57);
    for (let i = 1; i < 2371; i++) {
        const key = i.toString(16).padStart(64, '0');
        items.push({ hash: key, id: key.slice(-32), protectIntro: false, stamp: key });
        byHash[key] = { duration: 180, intro: edge, size: 9000000, tail: edge, version: 1 };
    }
    state.fadeResponse = {
        byHash,
        items,
        revision: 'c'.repeat(64),
        userId: state.fadeUserId,
        version: 1,
    };
    const page = await electronApp.firstWindow();
    await page.evaluate(
        (version) => localStorage.setItem('version', JSON.stringify(version)),
        packageVersion,
    );
    await login(page);
    const scope = await page.evaluate(() => {
        const { currentServer } = JSON.parse(localStorage.getItem('store_authentication')).state;
        return {
            serverId: currentServer.id,
            serverUrl: currentServer.url,
            userId: currentServer.userId,
        };
    });
    const request = { ...scope, duration: 12000, id, offline: false, size: 192044 };
    const protect = (win, offline) =>
        win.evaluate(async (q) => (await window.api.offline.fadeRecording(q))?.protectIntro, {
            ...request,
            offline,
        });
    await expect.poll(() => protect(page, false), { timeout: 15000 }).toBe(true);
    await page.evaluate(
        ({ id, serverId, url }) =>
            window.api.offline.syncAlbum({
                album: { id: 'fade-album', name: 'Test', serverId },
                tracks: [
                    {
                        song: {
                            _serverId: serverId,
                            album: 'Test',
                            albumId: 'fade-album',
                            artists: ['Fixture'],
                            bitRate: 128000,
                            codec: 'pcm_s16le',
                            container: 'wav',
                            duration: 12000,
                            id,
                            imageUrl: null,
                            name: 'Test',
                            sampleRate: 8000,
                            size: 192044,
                            updatedAt: '2026-01-01T00:00:00.000Z',
                        },
                        url,
                    },
                ],
            }),
        { ...scope, id, url },
    );
    await expect.poll(() => protect(page, true)).toBe(true);
    await page.locator('.media-player').getByRole('button', { name: 'Settings' }).click();
    const maximum = (win) => win.getByRole('slider', { name: 'Maximum crossfade duration' });
    await expect(maximum(page)).toHaveAttribute('aria-valuenow', '21');
    await maximum(page).press('ArrowLeft');
    await expect(maximum(page)).toHaveAttribute('aria-valuenow', '20');
    await electronApp.close();
    mockJellyfin.setAvailable(false);
    const restarted = await launchKatiesAmp({ appVersion, mockJellyfin, userDataDirectory });
    try {
        const offline = await restarted.firstWindow();
        await offline.waitForLoadState('domcontentloaded');
        await expect.poll(() => protect(offline, true), { timeout: 20000 }).toBe(true);
        expect(await offline.evaluate(() => window.api.offline.pairingStatus().paired)).toBe(false);
        await expect(offline.getByText('Server unavailable', { exact: true })).toBeVisible();
        await offline.locator('.media-player').getByRole('button', { name: 'Settings' }).click();
        await expect(offline.getByRole('combobox', { name: 'Crossfade style' })).toHaveValue(
            'Smart Fades',
        );
        await expect(maximum(offline)).toHaveAttribute('aria-valuenow', '20');
        await expect(offline.getByText('Using Equal Power until fade data arrives.')).toHaveCount(
            0,
        );
    } finally {
        await restarted.close().catch(() => {});
    }
});
