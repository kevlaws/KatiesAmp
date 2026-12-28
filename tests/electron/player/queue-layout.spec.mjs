import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const small = { height: 720, width: 1024 };
const fullyVisible = { ratio: 0.99 };

const widthOf = (panel) => panel.evaluate((element) => element.offsetWidth);

test.beforeEach(async ({ page }) => {
    await login(page);
    await page.setViewportSize(small);
    await page
        .locator('#left-sidebar')
        .getByText('Automation Album', { exact: true })
        .click({ button: 'right' });
    await page.getByRole('menuitem', { exact: true, name: 'Add to end of queue' }).click();
    await navigateTo(page, '/playlists/playlist-1/songs');
    await page.getByRole('button', { name: 'View queue' }).click();
    await expect(
        page.locator('#sidebar-queue').getByText('Automation Track 1', { exact: true }),
    ).toBeInViewport(fullyVisible);
});

test('@full keeps music and playback controls usable with the queue open on small screens', async ({
    page,
}) => {
    const main = page.getByRole('main');
    const sidebar = page.locator('#left-sidebar');
    const queue = page.locator('#sidebar-queue');
    const first = getSongCell(main, 'Automation Track 1');
    const play = main.getByRole('button', { exact: true, name: 'Play' });
    const search = page.getByRole('textbox', { name: 'Search tracks or artists' });

    await expect(first).toBeInViewport(fullyVisible);
    await expect(play).toBeInViewport(fullyVisible);
    await expect(search).toBeInViewport(fullyVisible);
    await search.fill('Automation Track 2');
    await expect(page.getByTestId('search-suggestion-song-song-2')).toBeInViewport(fullyVisible);
    await page.keyboard.press('Escape');

    await sidebar.getByText('Tracks', { exact: true }).click();
    await expect(page).toHaveURL(/\/library\/songs/);
    await getSongCell(main, 'Automation Track 3').click({ button: 'right' });
    await expect(
        page.getByRole('menuitem', { exact: true, name: 'Add to queue next' }),
    ).toBeInViewport(fullyVisible);
    await page.keyboard.press('Escape');

    await sidebar.getByText('Automation Album', { exact: true }).click();
    await expect(main.getByRole('heading', { name: 'Automation Album' })).toBeInViewport(
        fullyVisible,
    );
    await expect(play).toBeInViewport(fullyVisible);
    await expect(first).toBeInViewport(fullyVisible);
    await expect(queue.getByText('Automation Track 1', { exact: true })).toBeInViewport(
        fullyVisible,
    );
    await expect(page.locator('.media-player')).toBeInViewport(fullyVisible);
});

test('@full preserves sidebar choices while resizing the player with the queue open', async ({
    page,
}) => {
    const sidebar = page.locator('#sidebar');
    const main = page.getByRole('main');
    const queue = page.locator('#sidebar-queue');
    const toggle = page.getByRole('button', { name: 'View queue' });
    const first = getSongCell(main, 'Automation Track 1');

    await expect.poll(() => widthOf(main)).toBeGreaterThanOrEqual(480);
    await toggle.click();
    await expect(queue).toHaveCount(0);
    await expect.poll(() => widthOf(sidebar)).toBe(400);
    await toggle.click();
    await page.setViewportSize({ height: 600, width: 800 });
    await expect(first).toBeInViewport(fullyVisible);
    await expect(queue.getByText('Automation Track 1', { exact: true })).toBeInViewport(
        fullyVisible,
    );
    const player = page.locator('.media-player');
    await expect(player.getByRole('button', { exact: true, name: 'Stop' })).toBeInViewport(
        fullyVisible,
    );
    await expect(player.getByRole('button', { name: /^Repeat/ })).toBeInViewport(fullyVisible);
    await expect(toggle).toBeInViewport(fullyVisible);

    await page.setViewportSize({ height: 900, width: 1600 });
    await expect.poll(() => widthOf(sidebar)).toBe(400);
    await expect.poll(() => widthOf(queue)).toBe(600);
    await page.setViewportSize({ height: 768, width: 1366 });
    const bounds = await queue.boundingBox();
    await page.mouse.move(bounds.x + 2, bounds.y + 80);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 62, bounds.y + 80, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => widthOf(queue)).toBe(bounds.width - 60);

    await page.setViewportSize(small);
    await sidebar.getByRole('button', { exact: true, name: 'Menu' }).click();
    await page.getByText('Collapse sidebar', { exact: true }).click();
    await expect.poll(() => widthOf(sidebar)).toBe(80);
    await expect(first).toBeInViewport(fullyVisible);
    await page.setViewportSize({ height: 900, width: 1600 });
    await expect.poll(() => widthOf(sidebar)).toBe(80);
    await expect.poll(() => widthOf(queue)).toBe(bounds.width - 60);
});

test('@full keeps library rows reachable with the queue open at the bottom', async ({ page }) => {
    const main = page.getByRole('main');
    const queue = page.locator('#sidebar-queue');
    const first = getSongCell(main, 'Automation Track 1');
    const queued = queue.getByText('Automation Track 1', { exact: true });
    await page.locator('#left-sidebar').getByRole('button', { exact: true, name: 'Menu' }).click();
    await page.getByRole('button', { exact: true, name: 'Vertical' }).click();
    await page.keyboard.press('Escape');
    await expect.poll(() => widthOf(queue)).toBe(624);
    await expect(first).toBeInViewport(fullyVisible);
    await expect(queued).toBeInViewport(fullyVisible);

    await page.setViewportSize({ height: 600, width: 800 });
    await main.getByRole('heading', { name: 'Automation Playlist' }).hover();
    await page.mouse.wheel(0, 500);
    await expect(first).toBeInViewport(fullyVisible);
    await expect(queued).toBeInViewport(fullyVisible);
    await page.setViewportSize({ height: 900, width: 1600 });
    await expect.poll(() => queue.evaluate((element) => element.offsetHeight)).toBe(320);
    await expect.poll(() => widthOf(queue)).toBe(1200);
    await expect(first).toBeInViewport(fullyVisible);
});
