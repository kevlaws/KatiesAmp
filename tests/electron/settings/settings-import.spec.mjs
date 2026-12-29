import { readFile } from 'node:fs/promises';

import { expect, login, openPlaybackSettings, test } from '../fixtures/katiesamp-test.mjs';

test('@full reports invalid settings and imports a saved profile with partial lists', async ({
    electronApp,
    page,
}, testInfo) => {
    await login(page);
    await openPlaybackSettings(page);
    await page.getByRole('tab', { name: 'Advanced' }).click();

    const path = testInfo.outputPath('settings.json');
    await electronApp.evaluate(({ session }, location) => {
        session.defaultSession.once('will-download', (_event, item) => item.setSavePath(location));
    }, path);
    await page.getByRole('button', { name: 'Export settings' }).click();
    let exported;
    await expect(async () => {
        exported = JSON.parse(await readFile(path, 'utf8'));
        expect(exported.lists.albumDetail).toBeDefined();
    }).toPass({ timeout: 10000 });

    await page.getByRole('button', { name: 'Import settings' }).click();
    const modal = page.getByRole('dialog', { name: 'Import KatiesAmp settings' });
    const upload = (settings) =>
        modal.locator('input[type=file]').setInputFiles({
            buffer: Buffer.from(JSON.stringify(settings)),
            mimeType: 'application/json',
            name: 'settings.json',
        });

    const apply = modal.getByRole('button', { name: 'Import settings' });
    await upload({ ...exported, playback: { ...exported.playback, venueOutputBoostDB: 99 } });
    await expect(modal.getByText(/playback\.venueOutputBoostDB.*is incorrect/)).toBeVisible();
    await expect(apply).toHaveCount(0);

    await upload({
        ...exported,
        lists: { albumDetail: exported.lists.albumDetail },
        playback: { ...exported.playback, venueOutputBoostDB: 6 },
    });
    await apply.click();
    await expect(modal.getByText('Settings have been imported successfully!')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: 'Playback' }).click();
    await expect(page.getByRole('combobox', { name: 'Venue output boost' })).toHaveValue(/6 dB/);
});
