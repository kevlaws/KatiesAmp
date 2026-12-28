import { createMorningUpdates } from '../../../src/main/morning-updates.ts';
import {
    expect,
    getSongCell,
    launchKatiesAmp,
    login,
    navigateTo,
    test,
} from '../fixtures/katiesamp-test.mjs';

test.skip(process.platform !== 'win32', 'Windows taskbar behaviour');

const password = 'test-quit-password';
const dialog = (page) => page.getByRole('dialog', { name: 'Quit KatiesAmp' });
const openQuit = async (page) => {
    await page.evaluate(() => window.api.browser.quit());
    await expect(dialog(page)).toBeVisible();
};
const minimised = (electronApp) =>
    electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized());
const restore = async (electronApp) => {
    await electronApp.evaluate(({ app }) => app.emit('second-instance', {}, [], ''));
    await expect.poll(() => minimised(electronApp)).toBe(false);
    expect(electronApp.windows()).toHaveLength(1);
};

test('@full closing to the taskbar and declining Quit keep the same track playing', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    mockJellyfin.setSongDuration('song-1', 180, 0);
    await login(page);
    await page.evaluate(async (value) => {
        const settings = window.api.localSettings;
        await settings.adminPasswordSet(value);
        await settings.setSync('window_exit_to_tray', true);
        await settings.setSync('window_minimize_to_tray', true);
    }, password);
    await navigateTo(page, '/library/songs');
    await getSongCell(page, 'Automation Track 1').dblclick();
    const playing = () =>
        page.evaluate(
            () => [...document.querySelectorAll('audio')].find((a) => !a.paused)?.currentTime ?? 0,
        );
    await expect.poll(playing).toBeGreaterThan(0);
    await page.evaluate(() => {
        const audio = [...document.querySelectorAll('audio')].find((a) => !a.paused);
        window.quitTest = { audio, interruptions: [] };
        for (const name of ['pause', 'emptied', 'loadstart', 'ended']) {
            audio.addEventListener(name, () => window.quitTest.interruptions.push(name));
        }
    });
    const before = await playing();
    await electronApp.evaluate(({ BrowserWindow }) => {
        // A cancelled Windows sign-out must leave close protection in place.
        BrowserWindow.getAllWindows()[0].emit('query-session-end', { reasons: ['logoff'] });
    });
    await page.getByRole('button', { name: 'Minimise to taskbar' }).click();
    await expect.poll(() => minimised(electronApp)).toBe(true);
    await expect.poll(playing).toBeGreaterThan(before + 0.4);
    await restore(electronApp);

    await page.getByRole('button', { exact: true, name: 'Menu' }).click();
    await page.getByRole('menuitem', { exact: true, name: 'Quit' }).click();
    const prompt = dialog(page);
    await prompt.getByLabel('Administrator password').fill('incorrect-password');
    await prompt.getByRole('button', { name: 'Quit KatiesAmp' }).click();
    await expect(prompt).toContainText('The administrator password is incorrect.');
    await prompt.getByRole('button', { name: 'Cancel' }).click();
    await expect(prompt).toBeHidden();

    // Native Close window / Alt+F4 must also minimise, even with a pending prompt.
    await openQuit(page);
    await prompt.getByLabel('Administrator password').fill(password);
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect.poll(() => minimised(electronApp)).toBe(true);
    await restore(electronApp);
    await expect(prompt).toBeHidden();
    await openQuit(page);
    await expect(prompt.getByLabel('Administrator password')).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(prompt).toBeHidden();
    expect(await page.evaluate(() => window.quitTest.interruptions)).toEqual([]);
    expect(await page.evaluate(() => window.quitTest.audio.paused)).toBe(false);
    expect(await playing()).toBeGreaterThan(before);
});

test('@full Quit cannot create or overwrite a password and works offline with the correct one', async ({
    electronApp,
}) => {
    const page = await electronApp.firstWindow();
    await expect(page.getByLabel('Username')).toBeVisible();
    await openQuit(page);
    await expect(dialog(page)).toContainText('set a password in Settings');
    await expect(dialog(page).locator('input')).toHaveCount(0);
    await dialog(page).getByRole('button', { name: 'Cancel' }).click();
    expect(
        await page.evaluate(async (value) => {
            const settings = window.api.localSettings;
            const first = await settings.adminPasswordSet(value);
            const second = await settings.adminPasswordSet('replacement');
            await settings.setSync('admin_password', null);
            settings.set('admin_password.hash', 'invalid');
            return [first, second, await window.api.browser.confirmQuit('replacement')];
        }, password),
    ).toEqual([true, false, false]);
    await page.context().setOffline(true);
    await openQuit(page);
    await dialog(page).getByLabel('Administrator password').fill(password);
    const closed = page.waitForEvent('close');
    await dialog(page).getByRole('button', { name: 'Quit KatiesAmp' }).click();
    await closed;
});

test('@full a minimised player can quit for an approved 8am update and reopen with its settings', async ({
    electronApp,
    mockJellyfin,
    userDataDirectory,
}) => {
    const page = await electronApp.firstWindow();
    await expect(page.getByLabel('Username')).toBeVisible();
    await page.evaluate((value) => window.api.localSettings.adminPasswordSet(value), password);
    await openQuit(page);
    await page.evaluate(() => window.api.browser.exit());
    await expect.poll(() => minimised(electronApp)).toBe(true);

    // Real scheduler, isolated clock and no installer or network. Use the same
    // Electron quit path as a successfully started silent Windows installer.
    const plan = {
        date: '2026-12-25',
        id: 'a'.repeat(36),
        sha256: 'b'.repeat(64),
        version: '1.23.1',
    };
    let clock = new Date(2026, 11, 25, 7, 30);
    let installs = 0;
    const updates = createMorningUpdates({
        attempted: () => false,
        block: () => undefined,
        busy: () => undefined,
        markAttempt: () => {},
        now: () => clock,
        prepare: async () => async () => {
            installs++;
            await electronApp.evaluate(({ app }) => {
                setImmediate(() => app.quit());
            });
        },
        version: '1.23.0',
    });
    const tick = (playing = false) => updates.receive('test-pc', plan, updates.report(), playing);
    tick();
    await expect.poll(() => updates.report().status).toBe('ready');
    clock = new Date(2026, 11, 25, 8, 14);
    tick(true);
    expect(updates.report().reason).toBe('playback');
    tick();
    expect(updates.report().status).toBe('installing');
    expect(installs).toBe(0);
    const child = electronApp.process();
    const closed = page.waitForEvent('close');
    tick();
    tick();
    await closed;
    expect(installs).toBe(1);
    await expect.poll(() => child.exitCode).toBe(0);

    // Stand in for the installer's relaunch, using the same isolated profile.
    const restarted = await launchKatiesAmp({ mockJellyfin, userDataDirectory });
    try {
        const reopened = await restarted.firstWindow();
        await expect(reopened.getByLabel('Username')).toBeVisible();
        const passwordSet = await reopened.evaluate(() =>
            window.api.localSettings.adminPasswordIsSet(),
        );
        expect(passwordSet).toBe(true);
    } finally {
        await restarted.close();
    }
});

test('@full a committed Windows session end can close the player without an admin prompt', async ({
    electronApp,
}) => {
    const page = await electronApp.firstWindow();
    await expect(page.getByLabel('Username')).toBeVisible();
    const closed = page.waitForEvent('close');
    await electronApp.evaluate(({ BrowserWindow }) => {
        const [player] = BrowserWindow.getAllWindows();
        player.emit('session-end', { reasons: ['shutdown'] });
        player.close();
    });
    await closed;
});
