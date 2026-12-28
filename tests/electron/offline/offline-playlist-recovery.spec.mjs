import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const checkNow = (page) => page.evaluate(() => window.dispatchEvent(new Event('online')));

const seedPlaylist = async (page) => {
    await login(page);
    await navigateTo(page, '/playlists');
    const playlist = page.getByRole('main').getByText('Automation Playlist', { exact: true });
    await playlist.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Keep playlist available offline' }).click();
    await expect
        .poll(() =>
            page.evaluate(
                async () => (await window.api.offline.listPlaylists())[0]?.songIds.length,
            ),
        )
        .toBe(6);
};

const original = (page) =>
    page.evaluate(async () =>
        (await window.api.offline.listPlaylists()).find((item) => item.id === 'playlist-1'),
    );

const downloads = (mock) =>
    mock.state.requests.filter(({ pathname }) => pathname.toLowerCase().endsWith('/download'))
        .length;

test('@full backs off only the missing playlist and recovers without re-downloading', async ({
    mockJellyfin,
    page,
}) => {
    await page.clock.install();
    await seedPlaylist(page);
    const saved = await original(page);
    const before = downloads(mockJellyfin);

    // A second playlist with the same name is checked after the first in each pass.
    await page.evaluate(async (serverUrl) => {
        const [playlist] = await window.api.offline.listPlaylists();
        const entry = (await window.api.offline.list()).find((item) => item.song.id === 'song-1');
        await window.api.offline.syncPlaylist({
            playlist: { ...playlist, id: 'sibling' },
            silent: true,
            tracks: [{ song: entry.song, url: `${serverUrl}/Items/${entry.song.id}/Download` }],
        });
    }, mockJellyfin.url);

    const siblingRoute = /\/playlists\/sibling\/items\b/i;
    await page.route(siblingRoute, (route) =>
        route.fulfill({
            headers: { 'Access-Control-Allow-Origin': '*' },
            json: { Items: mockJellyfin.state.library.songs.slice(0, 1), TotalRecordCount: 1 },
        }),
    );
    let lookups = 0;
    let status = 404;
    await page.route(/\/playlists\/playlist-1\/items\b/i, (route) => {
        lookups += 1;
        if (status === 200) return route.continue();
        return route.fulfill({
            headers: { 'Access-Control-Allow-Origin': '*' },
            json: { error: 'Unavailable playlist' },
            status,
        });
    });

    const sync = async () => {
        const checkedSibling = page.waitForResponse(siblingRoute);
        await checkNow(page);
        await checkedSibling;
    };

    await sync();
    await sync();
    expect(lookups).toBe(1);
    expect(await original(page)).toEqual(saved);
    expect(await page.evaluate(async () => (await window.api.offline.list()).length)).toBe(6);

    const start = await page.evaluate(() => Date.now());
    const hour = 60 * 60 * 1000;
    await page.clock.setSystemTime(start + hour);
    await sync();
    expect(lookups).toBe(2);
    await page.clock.setSystemTime(start + 2 * hour);
    await sync();
    expect(lookups).toBe(2);

    // An explicit visit can recover access before the next background probe.
    status = 200;
    mockJellyfin.updateSong('song-6', { Name: 'Recovered recording' });
    await navigateTo(page, '/playlists/playlist-1/songs');
    await expect.poll(async () => (await original(page)).syncedAt).not.toBe(saved.syncedAt);
    expect((await original(page)).songIds).toEqual(saved.songIds);
    const recoveredLookups = lookups;
    await sync();
    expect(lookups).toBe(recoveredLookups + 1);
    expect(downloads(mockJellyfin)).toBe(before);
});

test('@full waits until pause to check a denied playlist and keeps the cached audio', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    await electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true);
    });
    await seedPlaylist(page);
    const saved = await original(page);
    const before = downloads(mockJellyfin);
    await navigateTo(page, '/library/songs');
    await getSongCell(page, 'Automation Track 1').dblclick();
    const pause = page.locator('.media-player').getByRole('button', { name: 'Pause' });
    await expect(pause).toBeVisible();
    const source = await page.evaluate(
        (serverId) => window.api.offline.resolve(serverId, 'song-1'),
        saved.serverId,
    );
    expect(source).not.toBeNull();
    const progress = () =>
        page.evaluate((url) => {
            // Chromium adds a slash after the offline host when it loads the URL.
            const expected = new URL(url).href;
            const active = [...document.querySelectorAll('audio')].find(
                (audio) => !audio.paused && audio.currentSrc === expected,
            );
            return active?.currentTime ?? 0;
        }, source.url);
    await expect.poll(progress).toBeGreaterThan(0);

    const route = /\/playlists\/playlist-1\/items\b/i;
    let checks = 0;
    await page.route(route, (request) => {
        checks += 1;
        return request.fulfill({
            headers: { 'Access-Control-Allow-Origin': '*' },
            json: { error: 'Access denied' },
            status: 403,
        });
    });
    const time = await progress();
    await checkNow(page);
    await expect.poll(progress).toBeGreaterThan(time + 0.5);
    expect(checks).toBe(0);
    const denied = page.waitForResponse(route);
    await pause.click();
    expect((await denied).status()).toBe(403);
    expect(await original(page)).toEqual(saved);
    expect(await page.evaluate(async () => (await window.api.offline.list()).length)).toBe(6);
    expect(downloads(mockJellyfin)).toBe(before);
});

test('@full retries a temporary playlist outage on reconnect and retains offline audio', async ({
    mockJellyfin,
    page,
}) => {
    await seedPlaylist(page);
    const saved = await original(page);
    const before = downloads(mockJellyfin);
    const route = /\/playlists\/playlist-1\/items\b/i;
    await page.route(
        route,
        (request) =>
            request.fulfill({
                headers: { 'Access-Control-Allow-Origin': '*' },
                json: { error: 'Temporary outage' },
                status: 503,
            }),
        { times: 1 },
    );

    const failed = page.waitForResponse(route);
    await checkNow(page);
    expect((await failed).status()).toBe(503);
    expect(await original(page)).toEqual(saved);
    mockJellyfin.updateSong('song-1', { Name: 'Restored track' });
    await checkNow(page);
    await expect.poll(async () => (await original(page)).syncedAt).not.toBe(saved.syncedAt);
    expect((await original(page)).songIds).toEqual(saved.songIds);
    expect(downloads(mockJellyfin)).toBe(before);
});
