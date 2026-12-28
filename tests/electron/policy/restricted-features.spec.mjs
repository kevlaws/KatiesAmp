import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import {
    expect,
    launchKatiesAmp,
    login,
    openPlaybackSettings,
    packageVersion,
    test,
} from '../fixtures/katiesamp-test.mjs';

test.use({ appVersion: '1.22.0' });

test('@full restricted product features are absent from navigation', async ({ page }) => {
    await login(page);
    await expect(page.getByText('Radio Stations', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /create playlist/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /auto dj/i })).toHaveCount(0);

    await openPlaybackSettings(page);
    await expect(page.getByText('Auto DJ', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Companion pairing code')).toBeVisible();
});

test('@full stable denies a saved pairing for another venue', async ({
    electronApp,
    mockJellyfin,
    page,
    userDataDirectory,
}) => {
    await login(page);
    const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'));
    expect(profile.toLowerCase()).toContain(userDataDirectory.toLowerCase());
    const deviceId = await page.evaluate(
        () => JSON.parse(localStorage.getItem('store_authentication')).state.deviceId,
    );
    await writeFile(
        join(profile, 'venue-monitor.json'),
        JSON.stringify({
            deviceId,
            origin: mockJellyfin.url,
            token: 'a'.repeat(43),
            userId: 'other-user',
        }),
    );
    await page.reload();
    await expect(page.locator('.media-player')).toBeVisible();
    expect(await page.evaluate(() => window.api.venuePlaylists.fullControls)).toBe(false);
    await openPlaybackSettings(page);
    await expect(page.getByText(/Import the pairing file for this PC/)).toBeVisible();
    expect(
        mockJellyfin.state.requests.some((r) => r.pathname.startsWith('/api/playlist-player')),
    ).toBe(false);
});

test('@full imports a verified pairing without restart and isolates stable playlist requests', async ({
    appVersion,
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    // This test closes the first window before teardown, so it owns both windows.
    const page = await electronApp.firstWindow();
    await page.evaluate(
        (version) => localStorage.setItem('version', JSON.stringify(version)),
        packageVersion,
    );
    await login(page);
    const profile = await electronApp.evaluate(({ app }) => app.getPath('userData'));
    expect(profile.toLowerCase()).toContain(userDataDirectory.toLowerCase());
    const deviceId = await page.evaluate(
        () => JSON.parse(localStorage.getItem('store_authentication')).state.deviceId,
    );
    const file = join(userDataDirectory, 'fixture.json');
    const requests = [];
    let permitted = false;
    const monitor = createServer(async (req, res) => {
        let data = '';
        for await (const chunk of req) data += chunk;
        requests.push({ body: JSON.parse(data), url: req.url });
        if (!permitted) res.writeHead(403);
        res.end(
            JSON.stringify(
                req.url.endsWith('/check')
                    ? { paired: true }
                    : {
                          command: null,
                          controlCommand: {
                              action: 'volume',
                              id: 'bad',
                              remainingMs: 8000,
                              track: 'x',
                              volume: 99,
                          },
                      },
            ),
        );
    });
    await new Promise((resolve) => monitor.listen(0, '127.0.0.1', resolve));
    try {
        const identity = { deviceId, userId: 'test-user' };
        const pairing = {
            ...identity,
            origin: 'http://127.0.0.1:' + monitor.address().port,
            token: 'p'.repeat(43),
        };
        await electronApp.evaluate(({ dialog }, path) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
            dialog.showMessageBox = async () => ({ response: 1 });
        }, file);
        await openPlaybackSettings(page);
        const button = page.getByRole('button', { name: 'Import pairing file' });
        await writeFile(file, JSON.stringify({ ...pairing, origin: 'http://monitor.invalid' }));
        await button.click();
        await expect(page.getByText(/Choose a valid pairing file/)).toBeVisible();
        await expect(button).toBeEnabled();
        await writeFile(file, JSON.stringify({ ...pairing, deviceId: 'other' }));
        await button.click();
        await expect(page.getByText(/Choose a valid pairing file/)).toBeVisible();
        expect(requests).toHaveLength(0);
        await writeFile(file, JSON.stringify(pairing));
        await button.click();
        await expect(page.getByText(/rejected the file/)).toBeVisible();
        expect(requests).toEqual([{ body: identity, url: '/api/playlist-player/check' }]);
        permitted = true;
        await button.click();
        await expect(page.getByText(/Connected. Venue Monitor/)).toBeVisible();
        expect((await readFile(join(profile, 'venue-monitor.bin'))).includes(pairing.token)).toBe(
            false,
        );
        const reply = await page.evaluate(
            (id) =>
                window.api.venuePlaylists.poll({
                    ...id,
                    controlReceipt: { id: 'x', status: 'failed' },
                    controls: { volume: 10 },
                    current: {
                        collection: 'Daytime',
                        collectionId: 'd',
                        playback: 'paused',
                        position: 0,
                        track: 'x',
                    },
                }),
            identity,
        );
        expect(reply.enabled).toBe(true);
        expect(reply.controlCommand).toBeUndefined();
        for (const { body, url } of requests.slice(2)) {
            expect(url).toBe('/api/playlist-player/switches');
            expect(body).not.toHaveProperty('controls');
            expect(body).not.toHaveProperty('controlReceipt');
        }
        // An invalid replacement must leave the verified, encrypted pairing intact.
        await writeFile(file, 'invalid file');
        await button.click();
        await expect(page.getByText(/Choose a valid pairing file/)).toBeVisible();
        await electronApp.close();
        requests.length = 0;
        const restarted = await launchKatiesAmp({ appVersion, mockJellyfin, userDataDirectory });
        try {
            await expect.poll(() => requests[0]?.url).toBe('/api/playlist-player/switches');
            expect(requests[0].body).toMatchObject(identity);
            expect(mockJellyfin.state.unexpectedRequests).toEqual([]);
        } finally {
            await restarted.close().catch(() => {});
        }
    } finally {
        monitor.closeAllConnections();
        monitor.close();
    }
});
