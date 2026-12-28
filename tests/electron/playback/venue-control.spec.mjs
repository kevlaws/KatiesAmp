import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

test.use({ appVersion: '1.20.0-beta.8' });

async function monitorFor(deviceId) {
    let pending, receipt, snapshot;
    const server = createServer(async (req, res) => {
        let body = '';
        for await (const part of req) body += part;
        const input = JSON.parse(body);
        snapshot = input;
        receipt = input.controlReceipt || receipt;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ command: null, controlCommand: pending ?? null }));
        pending = null;
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    return {
        close: () =>
            new Promise((done) => {
                server.close(done);
                server.closeAllConnections();
            }),
        async command(action, extra = {}, expectedStatus = 'applied') {
            await expect.poll(() => snapshot?.controls?.version).toBe(1);
            const id = String(Date.now()) + action;
            receipt = null;
            pending = {
                action,
                id,
                remainingMs: 12000,
                track: snapshot.current.track,
                ...extra,
                ...(action === 'queue'
                    ? { expectedQueue: snapshot.controls.requests.map((row) => row.key).join('.') }
                    : {}),
            };
            await expect.poll(() => receipt?.id, { timeout: 15000 }).toBe(id);
            expect(receipt.status, action).toBe(expectedStatus);
        },
        current: () => snapshot,
        pairing: {
            deviceId,
            origin: 'http://127.0.0.1:' + server.address().port,
            token: 'b'.repeat(43),
            userId: 'test-user',
        },
    };
}

for (const transitionType of ['normal', 'crossfade'])
    test(
        '@full Venue Control preserves ordered requests and playback controls with ' +
            transitionType,
        async ({ electronApp, mockJellyfin, page }) => {
            test.setTimeout(150000);
            mockJellyfin.setSongDuration('song-1', 120);
            mockJellyfin.setSongDuration('song-2', 120);
            mockJellyfin.setSongDuration('song-5', 8);
            mockJellyfin.setSongDuration('song-6', 8);
            await login(page);
            const deviceId = await page.evaluate(
                    () => JSON.parse(localStorage.getItem('store_authentication')).state.deviceId,
                ),
                monitor = await monitorFor(deviceId),
                profile = await electronApp.evaluate(({ app }) => app.getPath('userData'));
            try {
                await writeFile(
                    join(profile, 'venue-monitor.json'),
                    JSON.stringify(monitor.pairing),
                );
                await page.evaluate(async (mode) => {
                    const db = await new Promise((resolve, reject) => {
                        const r = indexedDB.open('keyval-store');
                        r.onsuccess = () => resolve(r.result);
                        r.onerror = () => reject(r.error);
                    });
                    await new Promise((resolve, reject) => {
                        const tx = db.transaction('keyval', 'readwrite');
                        tx.objectStore('keyval').put(
                            JSON.stringify({
                                state: {
                                    player: {
                                        crossfadeDuration: 3,
                                        transitionType: mode,
                                        volume: 35,
                                    },
                                },
                                version: 3,
                            }),
                            'player-store',
                        );
                        tx.oncomplete = resolve;
                        tx.onerror = reject;
                    });
                    db.close();
                }, transitionType);
                await page.reload();
                await monitor.command('volume', { volume: 35 });
                await navigateTo(page, '/library/album-artists/artist-1');
                await getSongCell(page, 'Automation Track 1').dblclick();
                const bar = page.locator('.media-player');
                await expect(bar.getByText('Automation Track 1', { exact: true })).toBeVisible();
                await expect
                    .poll(() => monitor.current()?.controls?.title)
                    .toBe('Automation Track 1');
                expect(monitor.current().controls.duration).toBe(120);
                await monitor.command('volume', { volume: 45 });
                await expect.poll(() => monitor.current()?.controls.volume).toBe(45);
                await monitor.command('pause');
                await expect
                    .poll(() =>
                        page
                            .locator('audio')
                            .evaluateAll((rows) => rows.every((audio) => audio.paused)),
                    )
                    .toBe(true);
                await monitor.command('play');
                await expect
                    .poll(() =>
                        page
                            .locator('audio')
                            .evaluateAll((rows) => rows.some((audio) => !audio.paused)),
                    )
                    .toBe(true);
                await page.evaluate(() => {
                    window.venueFadeLevels = [];
                    window.venueFadeTimer = setInterval(() => {
                        const a = [...document.querySelectorAll('audio')].find(
                            (audio) => !audio.paused,
                        );
                        if (a) window.venueFadeLevels.push(a.volume);
                    }, 30);
                });
                await monitor.command('fade-out');
                const levels = await page.evaluate(() => {
                    clearInterval(window.venueFadeTimer);
                    return window.venueFadeLevels;
                });
                expect(levels.some((value) => value > 0 && value < Math.max(...levels) * 0.8)).toBe(
                    true,
                );
                await expect
                    .poll(() =>
                        page
                            .locator('audio')
                            .evaluateAll((rows) => rows.every((audio) => audio.paused)),
                    )
                    .toBe(true);
                expect(monitor.current().controls.volume).toBe(45);
                await monitor.command('fade-in');
                await expect
                    .poll(() =>
                        page
                            .locator('audio')
                            .evaluateAll((rows) =>
                                rows.some((audio) => !audio.paused && audio.volume > 0),
                            ),
                    )
                    .toBe(true);
                expect(monitor.current().controls.volume).toBe(45);
                await monitor.command('queue', { ids: ['song-5', 'song-6'] });
                await expect
                    .poll(() => monitor.current()?.controls.requests.map((row) => row.id))
                    .toEqual(['song-5', 'song-6']);
                await expect(bar.getByText('Automation Track 1', { exact: true })).toBeVisible();
                await monitor.command('queue', { ids: ['song-6', 'song-5'] });
                await expect
                    .poll(() => monitor.current()?.controls.requests.map((row) => row.id))
                    .toEqual(['song-6', 'song-5']);
                await monitor.command('queue', { ids: ['song-5'] });
                await expect
                    .poll(() => monitor.current()?.controls.requests.map((row) => row.id))
                    .toEqual(['song-5']);
                await monitor.command('queue', { ids: ['song-5', 'song-6'] });
                await page.evaluate(() => {
                    window.venueSkipLevels = [];
                    window.venueSkipTimer = setInterval(() => {
                        const audios = [...document.querySelectorAll('audio')];
                        const level = (id) =>
                            audios.find(
                                (audio) =>
                                    !audio.paused && audio.currentSrc.includes('/' + id + '/'),
                            )?.volume ?? 0;
                        window.venueSkipLevels.push({
                            incoming: level('song-5'),
                            outgoing: level('song-1'),
                        });
                    }, 20);
                });
                await monitor.command('skip');
                expect(monitor.current().controls.fading).toBe(true);
                await expect(bar.getByText('Automation Track 5', { exact: true })).toBeVisible({
                    timeout: 12000,
                });
                const skipLevels = await page.evaluate(() => {
                    clearInterval(window.venueSkipTimer);
                    return window.venueSkipLevels;
                });
                const peak = Math.max(...skipLevels.map((row) => row.outgoing));
                expect(
                    skipLevels.filter((row) => row.outgoing > 0 && row.incoming > 0).length,
                ).toBeGreaterThan(3);
                expect(
                    skipLevels.some(
                        (row) =>
                            row.outgoing > 0 &&
                            row.outgoing < peak * 0.9 &&
                            row.incoming > 0 &&
                            row.incoming < peak * 0.9,
                    ),
                ).toBe(true);
                expect(monitor.current().controls.volume).toBe(45);
                await expect(bar.getByText('Automation Track 6', { exact: true })).toBeVisible({
                    timeout: 12000,
                });
                await expect(bar.getByText('Automation Track 2', { exact: true })).toBeVisible({
                    timeout: 12000,
                });
                await expect.poll(() => monitor.current()?.controls.requests.length).toBe(0);
                await expect
                    .poll(() => monitor.current()?.controls.title)
                    .toBe('Automation Track 2');
                await monitor.command('pause');
                await monitor.command('skip', {}, 'failed');
                await expect(bar.getByText('Automation Track 2', { exact: true })).toBeVisible();
                await expect
                    .poll(() =>
                        page
                            .locator('audio')
                            .evaluateAll((rows) => rows.every((audio) => audio.paused)),
                    )
                    .toBe(true);
            } catch (error) {
                await test.info().attach('playback-state', {
                    body: Buffer.from(
                        JSON.stringify({
                            audio: await page.locator('audio').evaluateAll((rows) =>
                                rows.map((audio) => ({
                                    duration: audio.duration,
                                    ended: audio.ended,
                                    error: audio.error?.code,
                                    paused: audio.paused,
                                    position: audio.currentTime,
                                    ready: audio.readyState,
                                    src: audio.currentSrc,
                                    volume: audio.volume,
                                })),
                            ),
                            monitor: monitor.current(),
                        }),
                    ),
                    contentType: 'application/json',
                });
                throw error;
            } finally {
                await monitor.close();
            }
        },
    );
