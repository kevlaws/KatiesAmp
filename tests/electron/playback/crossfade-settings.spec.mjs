import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const playingTime = (page) =>
    page.evaluate(() => {
        const active = [...document.querySelectorAll('audio')].find((audio) => !audio.paused);
        return active?.currentTime ?? 0;
    });

const playingAudioCount = (page) =>
    page.evaluate(
        () => [...document.querySelectorAll('audio')].filter((audio) => !audio.paused).length,
    );

const seedLegacyCrossfade = (page, duration, style) =>
    page.evaluate(
        (player) =>
            new Promise((resolve, reject) => {
                const request = indexedDB.open('keyval-store');
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const database = request.result;
                    const transaction = database.transaction('keyval', 'readwrite');
                    transaction.onerror = () => reject(transaction.error);
                    transaction.oncomplete = () => {
                        database.close();
                        resolve(undefined);
                    };
                    transaction.objectStore('keyval').put(
                        JSON.stringify({
                            state: { player },
                            version: 3,
                        }),
                        'player-store',
                    );
                };
            }),
        { crossfadeDuration: duration, crossfadeStyle: style },
    );

const openPlayerSettings = (page) =>
    page.locator('.media-player').getByRole('button', { name: 'Settings' }).click();

const styleInput = (page) => page.getByRole('combobox', { exact: true, name: 'Crossfade style' });
const slider = (page, name = 'Crossfade duration') =>
    page.getByRole('slider', { exact: true, name });

test('@full new installs use Smart Fades when analysis arrives and remember both duration settings', async ({
    mockJellyfin,
    page,
}) => {
    const state = mockJellyfin.state;
    state.fadeUserId = '1'.repeat(32);
    await login(page);
    await openPlayerSettings(page);
    const style = styleInput(page);
    const maximum = slider(page, 'Maximum crossfade duration');
    await expect(style).toHaveValue('Smart Fades');
    await expect(page.getByText('Using Equal Power until fade data arrives.')).toBeVisible();
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '21');

    const hash = 'b'.repeat(64);
    state.fadeResponse = {
        byHash: { [hash]: { duration: 60, intro: [-20], size: 100, tail: [-20], version: 1 } },
        items: [{ hash, id: 'a'.repeat(32), protectIntro: false, stamp: 'd'.repeat(64) }],
        revision: 'c'.repeat(64),
        userId: state.fadeUserId,
        version: 1,
    };
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(maximum).toHaveAttribute('aria-valuenow', '21');
    await expect(maximum).toBeEnabled();
    await style.click();
    await expect(page.getByRole('option')).toHaveText(['Equal Power', 'Smart Fades']);
    await page.getByRole('option', { name: 'Equal Power' }).click();
    await slider(page).press('ArrowLeft');
    await slider(page).press('ArrowLeft');
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '19');

    await style.click();
    await page.getByRole('option', { name: 'Smart Fades' }).click();
    await expect(maximum).toHaveAttribute('aria-valuenow', '21');
    await maximum.press('ArrowLeft');
    await expect(maximum).toHaveAttribute('aria-valuenow', '20');
    await page.reload();
    await openPlayerSettings(page);
    await expect(style).toHaveValue('Smart Fades');
    await expect(maximum).toHaveAttribute('aria-valuenow', '20');
    await style.click();
    await page.getByRole('option', { name: 'Equal Power' }).click();
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '19');
    await page.reload();
    await openPlayerSettings(page);
    await expect(style).toHaveValue('Equal Power');
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '19');
});

test('@full a saved legacy style is retained but cannot be newly selected', async ({ page }) => {
    await login(page);
    await seedLegacyCrossfade(page, 6, 'linear');
    await page.reload();
    await openPlayerSettings(page);
    const style = styleInput(page);
    await expect(style).toHaveAttribute('placeholder', 'Previously saved style');
    await expect(style).toHaveValue('');
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '6');
    await style.click();
    await expect(page.getByRole('option')).toHaveText(['Equal Power']);
    await page.getByRole('option', { name: 'Equal Power' }).click();
    await expect(style).toHaveValue('Equal Power');
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '6');
});

test('@full defaults crossfade to 21 seconds and preserves an edited duration', async ({
    page,
}) => {
    await login(page);
    await navigateTo(page, '/library/songs');

    const song = getSongCell(page, 'Automation Track 1');
    await expect(song).toBeVisible({ timeout: 15_000 });
    await song.dblclick();
    await expect.poll(() => playingTime(page)).toBeGreaterThan(0);

    await page.locator('.media-player').getByRole('button', { name: 'Settings' }).click();

    const duration = page.getByRole('slider', { name: 'Crossfade duration' });
    await expect(duration).toBeEnabled();
    await expect(duration).toHaveAttribute('aria-valuenow', '21');

    const timeBeforeChange = await playingTime(page);
    await duration.focus();
    await duration.press('ArrowLeft');

    await expect(duration).toHaveAttribute('aria-valuenow', '20');
    await expect.poll(() => playingTime(page)).toBeGreaterThan(timeBeforeChange);

    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.locator('.media-player').getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByRole('slider', { name: 'Crossfade duration' })).toHaveAttribute(
        'aria-valuenow',
        '20',
    );
});

test('@full caps a 21-second crossfade to the shorter incoming track', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setSongDuration('song-1', 60);
    await login(page);
    await navigateTo(page, '/library/songs');

    const song = getSongCell(page, 'Automation Track 1');
    await expect(song).toBeVisible({ timeout: 15_000 });
    await song.dblclick();

    await page.waitForFunction(() =>
        [...document.querySelectorAll('audio')].some(
            (audio) => !audio.paused && Number.isFinite(audio.duration) && audio.duration > 0,
        ),
    );
    await page.evaluate(() => {
        const audioElements = [...document.querySelectorAll('audio')];
        const active = audioElements.find((audio) => !audio.paused);
        if (!active) throw new Error('No active audio element is available');

        active.dataset.crossfadeTestActive = 'true';
        active.currentTime = 40;
    });

    await expect.poll(() => playingAudioCount(page)).toBe(1);
    await page.waitForTimeout(1_500);
    await expect.poll(() => playingAudioCount(page)).toBe(1);

    await page.evaluate(() => {
        const active = document.querySelector('audio[data-crossfade-test-active="true"]');
        if (!active) throw new Error('No active audio element is available');
        active.currentTime = 54.5;
    });
    await expect.poll(() => playingAudioCount(page)).toBe(2);
});

test('@full preserves a legacy five-second crossfade during store hydration', async ({ page }) => {
    await login(page);
    await seedLegacyCrossfade(page, 5);

    await page.reload();
    await page.waitForLoadState('domcontentloaded');
    await page.locator('.media-player').getByRole('button', { name: 'Settings' }).click();

    await expect(styleInput(page)).toHaveValue('Equal Power');
    await expect(slider(page)).toHaveAttribute('aria-valuenow', '5');
});
