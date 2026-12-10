import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

test.use({ appVersion: '1.20.0' });

test('@full restricted product features are absent from navigation', async ({ page }) => {
    await login(page);
    await expect(page.getByText('Radio Stations', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /create playlist/i })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /auto dj/i })).toHaveCount(0);

    await navigateTo(page, '/settings');
    const administratorDialog = page.getByRole('dialog', { name: 'Administrator access' });
    await expect(administratorDialog).toBeVisible();
    await administratorDialog
        .getByRole('textbox', { exact: true, name: 'Administrator password' })
        .fill('restricted-features-test-password');
    await administratorDialog
        .getByRole('textbox', { exact: true, name: 'Confirm administrator password' })
        .fill('restricted-features-test-password');
    await administratorDialog.getByRole('button', { name: 'Set password and continue' }).click();
    await page.getByRole('tab', { name: 'Playback' }).click();
    await expect(page.getByText('Auto DJ', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Companion pairing code')).toBeVisible();
});

test('@full stable ignores a saved Venue Monitor pairing', async ({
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
            userId: 'test-user',
        }),
    );
    await page.reload();
    await expect(page.locator('.media-player')).toBeVisible();
    expect(await page.evaluate(() => typeof window.api.venueControl)).toBe('undefined');
    expect(mockJellyfin.state.requests.some((r) => r.pathname === '/api/playlist-player')).toBe(
        false,
    );
});
