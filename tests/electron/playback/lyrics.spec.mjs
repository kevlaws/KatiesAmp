import { once } from 'node:events';
import { createServer } from 'node:http';

import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

test('@full online lyrics load, fail and cancel without interrupting playback', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setSongDuration('song-1', 90);
    await login(page);
    await navigateTo(page, '/library/songs');
    await getSongCell(page, 'Automation Track 1').dblclick();
    await page.waitForFunction(() =>
        [...document.querySelectorAll('audio')].some(
            (audio) => !audio.paused && audio.currentTime > 0.2,
        ),
    );
    const playback = await page.evaluateHandle(() => {
        const audio = [...document.querySelectorAll('audio')].find((item) => !item.paused);
        const start = audio.currentTime;
        const interruptions = [];
        for (const event of ['pause', 'emptied', 'error', 'waiting', 'seeking']) {
            audio.addEventListener(event, () => interruptions.push(event));
        }
        return () => ({ elapsed: audio.currentTime - start, interruptions, paused: audio.paused });
    });

    let slowStarted = false;
    let slowClosed = false;
    const server = createServer((request, response) => {
        if (request.url === '/slow') {
            slowStarted = true;
            response.once('close', () => {
                slowClosed = true;
            });
            return;
        }
        if (request.url === '/missing') return response.writeHead(404).end();
        if (request.url === '/empty') return response.end();
        if (request.url === '/malformed') return response.end('<div data-lyrics-container=');
        if (request.url === '/oversized')
            return response.end('<div class="lyrics">' + 'x'.repeat(4 * 1024 * 1024));
        response.end('<div data-lyrics-container="true">A &amp; B<br><a>C</a></div>');
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const lookup = (path) =>
        page.evaluate(
            ({ id, url }) =>
                window.api.lyrics.getRemoteLyricsByRemoteId(
                    { remoteSongId: url, remoteSource: 'Genius' },
                    id,
                ),
            { id: path, url: 'http://127.0.0.1:' + server.address().port + '/' + path },
        );

    try {
        const slow = lookup('slow');
        await expect.poll(() => slowStarted).toBe(true);
        expect(await lookup('ok')).toBe('A & B\nC');
        expect(slowClosed).toBe(false);
        await page.evaluate(() => window.api.lyrics.cancelRequest('slow'));
        await expect.poll(() => slowClosed, { timeout: 3000 }).toBe(true);
        expect(await slow).toBeNull();
        for (const path of ['missing', 'empty', 'malformed', 'oversized']) {
            expect(await lookup(path), path).toBeNull();
        }
        expect(await lookup('retry')).toBe('A & B\nC');

        await expect.poll(() => playback.evaluate((read) => read().elapsed)).toBeGreaterThan(1);
        expect(await playback.evaluate((read) => read())).toMatchObject({
            interruptions: [],
            paused: false,
        });
        await expect(
            page.locator('.media-player').getByText('Automation Track 1', { exact: true }),
        ).toBeVisible();
    } finally {
        server.close();
        server.closeAllConnections();
    }
});
