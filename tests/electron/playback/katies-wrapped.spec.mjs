import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const title = 'Katie’s Wrapped';
const launcher = (page) => page.getByRole('button', { exact: true, name: title });
const dialog = (page) => page.getByRole('dialog', { exact: true, name: title });

const startMusic = async (page, mockJellyfin) => {
    mockJellyfin.setSongDuration('song-1', 90);
    await login(page);
    await navigateTo(page, '/library/songs');
    await getSongCell(page, 'Automation Track 1').dblclick();
    await page.waitForFunction(() =>
        [...document.querySelectorAll('audio')].some(
            (audio) =>
                !audio.paused && audio.currentTime > 1 && audio.currentSrc.includes('/song-1/'),
        ),
    );

    // Keep the original audio element and listen between assertions, including brief pause/resume cycles.
    const monitor = await page.evaluateHandle(() => {
        const audio = [...document.querySelectorAll('audio')].find((element) => !element.paused);
        const graph = window.__katiesAmpAudioAutomation;
        const interruptions = [];
        for (const event of [
            'pause',
            'seeking',
            'waiting',
            'ended',
            'emptied',
            'error',
            'volumechange',
        ]) {
            audio.addEventListener(event, () => interruptions.push(event));
        }
        graph.context.addEventListener('statechange', () =>
            interruptions.push(graph.context.state),
        );
        const analyser = graph.dsp.outputAnalyser;
        const samples = new Float32Array(analyser.fftSize);
        const settings = () => [
            audio.currentSrc,
            audio.volume,
            audio.muted,
            audio.sinkId,
            graph.context.sinkId,
            graph.dsp.venueOutputGain.gain.value,
        ];
        const initial = JSON.stringify(settings());
        return () => {
            analyser.getFloatTimeDomainData(samples);
            return {
                audible: samples.some((value) => Math.abs(value) > 0.001),
                interruptions,
                playing: audio.isConnected && !audio.paused && graph.context.state === 'running',
                sameOutput:
                    initial === JSON.stringify(settings()) &&
                    graph === window.__katiesAmpAudioAutomation,
                time: audio.currentTime,
            };
        };
    });

    let lastTime = 0;
    const checkMusic = async () => {
        const read = () => monitor.evaluate((sample) => sample());
        await expect.poll(async () => (await read()).time).toBeGreaterThan(lastTime + 0.15);
        const { time, ...output } = await read();
        expect(output).toEqual({
            audible: true,
            interruptions: [],
            playing: true,
            sameOutput: true,
        });
        lastTime = time;
    };
    await checkMusic();
    return checkMusic;
};

test('@full Katie’s Wrapped plays silently without interrupting the music or changing its output', async ({
    mockJellyfin,
    page,
}) => {
    await page.clock.install({ time: new Date('2026-12-15T12:00:00Z') });
    const checkMusic = await startMusic(page, mockJellyfin);
    const open = launcher(page);
    const popup = dialog(page);
    const film = popup.locator('video');

    await expect(open).toBeVisible();
    await expect(page.locator('video')).toHaveCount(0);
    const search = await page
        .getByRole('textbox', { name: 'Search tracks or artists' })
        .boundingBox();
    expect((await open.boundingBox()).x).toBeGreaterThan(search.x + search.width);
    await page.screenshot({ path: test.info().outputPath('button.png') });
    await open.press('Space');
    await expect(popup).toBeVisible();
    await expect.poll(() => film.evaluate((video) => video.currentTime)).toBeGreaterThan(0.3);
    await expect(film).toHaveJSProperty('muted', true);
    expect(await film.evaluate((video) => video.currentSrc)).toMatch(/^file:.*\.mp4$/i);
    await page.screenshot({ path: test.info().outputPath('wrapped.png') });
    await checkMusic();

    await popup.getByRole('button', { name: 'Pause video' }).press('Space');
    await expect(film).toHaveJSProperty('paused', true);
    await popup.getByRole('slider', { name: 'Video position' }).press('End');
    await expect.poll(() => film.evaluate((video) => video.currentTime)).toBeGreaterThan(35);
    await checkMusic();

    await popup.getByRole('button', { name: 'Replay video' }).click();
    await expect(film).toHaveJSProperty('paused', false);
    await expect(film).toHaveJSProperty('muted', true);
    expect(await film.evaluate((video) => video.currentTime)).toBeLessThan(5);
    await checkMusic();

    const close = popup.getByRole('button', { name: 'Close Katie’s Wrapped' });
    await expect(close).toBeInViewport();
    await close.click();
    await expect(page.locator('video')).toHaveCount(0);
    await checkMusic();
    await open.click();
    await expect(film).toHaveJSProperty('paused', false);
    await page.keyboard.press('Escape');
    await expect(popup).toHaveCount(0);
    await checkMusic();
    await page.getByRole('button', { name: 'View queue' }).click();
    await expect(page.locator('#sidebar-queue')).toContainText('Automation Track 2');
});

test('@full Katie’s Wrapped fits smaller screens and opens offline', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-12-31T18:00:00Z') });
    await login(page);
    const open = launcher(page);
    const popup = dialog(page);
    const film = popup.locator('video');
    const close = popup.getByRole('button', { name: 'Close Katie’s Wrapped' });
    const replay = popup.getByRole('button', { name: 'Replay video' });
    await page.context().setOffline(true);
    try {
        for (const [width, height] of [
            [1366, 768],
            [1024, 600],
            [800, 600],
            [480, 760],
        ]) {
            await page.setViewportSize({ height, width });
            await expect(open).toBeInViewport({ ratio: 0.99 });
            const search = await page
                .getByRole('textbox', { name: 'Search tracks or artists' })
                .boundingBox();
            expect((await open.boundingBox()).x).toBeGreaterThan(search.x + search.width);
            await open.click();
            await expect
                .poll(() => film.evaluate((video) => video.currentTime))
                .toBeGreaterThan(0.3);
            await expect(film).toBeInViewport({ ratio: 0.99 });
            await expect(close).toBeInViewport({ ratio: 0.99 });
            await expect(replay).toBeInViewport({ ratio: 0.99 });
            await close.click();
            await expect(popup).toHaveCount(0);
        }
    } finally {
        await page.context().setOffline(false);
    }
});

test('@full the queue advances normally while Katie’s Wrapped is open', async ({ page }) => {
    await page.clock.install({ time: new Date('2026-12-24T18:00:00Z') });
    await login(page);
    await navigateTo(page, '/library/songs');
    await getSongCell(page, 'Automation Track 1').dblclick();
    const bar = page.locator('.media-player');
    await expect(bar.getByText('Automation Track 1', { exact: true })).toBeVisible();
    await launcher(page).click();
    const film = dialog(page).locator('video');
    await expect(film).toHaveJSProperty('paused', false);
    await expect(bar.getByText('Automation Track 2', { exact: true })).toBeVisible({
        timeout: 20_000,
    });
    await page.waitForFunction(() =>
        [...document.querySelectorAll('audio')].some(
            (audio) =>
                !audio.paused && audio.currentTime > 0 && audio.currentSrc.includes('/song-2/'),
        ),
    );
    await expect(film).toHaveJSProperty('paused', false);
    await page.mouse.click(10, 200);
    await expect(film).toHaveCount(0);
    await expect(bar.getByText('Automation Track 2', { exact: true })).toBeVisible();
});

test('@full Katie’s Wrapped expires at UK midnight after 7 January even while playing', async ({
    mockJellyfin,
    page,
}) => {
    await page.clock.install({ time: new Date('2027-01-07T23:59:00Z') });
    const checkMusic = await startMusic(page, mockJellyfin);
    await launcher(page).click();
    await expect(dialog(page).locator('video')).toHaveJSProperty('paused', false);
    await page.clock.fastForward(61_000);
    await expect(launcher(page)).toHaveCount(0);
    await expect(page.locator('video')).toHaveCount(0);
    await expect(dialog(page)).toHaveCount(0);
    await checkMusic();
});

test('@full Katie’s Wrapped starts in December and does not return a year later', async ({
    page,
}) => {
    await page.clock.install({ time: new Date('2026-11-30T23:59:00Z') });
    await login(page);
    await expect(launcher(page)).toHaveCount(0);
    await page.clock.fastForward(61_000);
    await expect(launcher(page)).toBeVisible();
    await page.clock.setSystemTime(new Date('2027-12-15T12:00:00Z'));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(launcher(page)).toHaveCount(0);
});
