import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

const feed = 'https://widgets.gigpig.uk/calendar/whatson?*';
const birmingham = '9720c1ad-93f0-416a-906c-870d44d48419';
const york = 'bd23c9a4-fc19-4694-953d-13190a8a93e1';
const event = (venue, artist, start, id = 1) => ({
    artist: { name: artist },
    id,
    start,
    venue: { uuid: venue },
});
const documentsTitle = 'Music & DJ Resources';
const musicTitle = 'Today’s live music';

test('@full aligns wrapped artists with their first line in the live music sidebar', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.state.username = 'Birmingham';
    mockJellyfin.state.isAdmin = false;
    await page.clock.install({ time: new Date('2026-12-14T12:00:00Z') });
    const artists = ['Ollie Charles', 'Gareth Humphreys and the Dirty Martinis', 'Rob Latimer'];
    const times = ['17:00', '20:00', '22:00'];
    await page.route(feed, (route) =>
        route.fulfill({
            json: {
                data: artists.map((artist, i) =>
                    event(birmingham, artist, '2026-12-14T' + times[i] + ':00Z', i + 1),
                ),
                success: true,
            },
        }),
    );
    await login(page, { username: 'Birmingham' });
    const table = page.locator('#left-sidebar').getByRole('table', { name: musicTitle });
    await expect(table.locator('tbody td:last-child')).toHaveText(artists);
    await expect(table.locator('time')).toHaveText(times);
    for (const width of [260, 320, 400]) {
        await page.locator('#main-content').evaluate((main, value) => {
            main.style.setProperty('--sidebar-width', value + 'px');
        }, width);
        // The sidebar's inner area excludes the one-pixel divider.
        await expect(page.locator('#main-content')).toHaveCSS(
            'grid-template-columns',
            new RegExp('^' + width + 'px '),
        );
        const rows = await table.evaluate(async (element) => {
            await document.fonts.ready;
            const lines = (node) => {
                const range = document.createRange();
                range.selectNodeContents(node);
                return [...range.getClientRects()].map((rect) => ({
                    bottom: rect.bottom,
                    left: rect.left,
                    right: rect.right,
                    top: rect.top,
                }));
            };
            return [...element.tBodies[0].rows].map((row) => ({
                artist: lines(row.cells[1]),
                bounds: row.cells[1].getBoundingClientRect().toJSON(),
                dash: lines(row.querySelector('[aria-hidden="true"]'))[0],
                time: lines(row.querySelector('time'))[0],
            }));
        });
        if (width < 400) expect(rows[1].artist.length).toBeGreaterThan(1);
        expect(rows[0].artist).toHaveLength(1);
        expect(rows[2].artist).toHaveLength(1);
        for (const { artist, bounds, dash, time } of rows) {
            expect(Math.abs(time.top - artist[0].top)).toBeLessThanOrEqual(1);
            expect(Math.abs(dash.top - artist[0].top)).toBeLessThanOrEqual(1);
            expect(dash.left).toBeGreaterThan(time.right);
            expect(artist[0].left).toBeGreaterThan(dash.right);
            for (const line of artist) {
                expect(line.left).toBeCloseTo(rows[0].artist[0].left, 0);
                expect(line.right).toBeLessThanOrEqual(bounds.right + 1);
                expect(line.bottom).toBeLessThanOrEqual(bounds.bottom + 1);
            }
        }
        await table.screenshot({ path: test.info().outputPath('birmingham-' + width + '.png') });
    }
});

test('@full keeps the live music heading clear of the venue selector', async ({ page }) => {
    await login(page);
    await navigateTo(page, '/live-music');
    const heading = page.getByRole('heading', { level: 1, name: 'Live music' });
    const selector = heading.locator('..').getByLabel('Choose venue', { exact: true });
    for (const width of [1600, 800]) {
        await page.setViewportSize({ height: 900, width });
        await expect(selector).toBeVisible();
        const textBottom = await heading.evaluate(async (element) => {
            await document.fonts.ready;
            const text = document.createRange();
            text.selectNodeContents(element);
            return text.getBoundingClientRect().bottom;
        });
        const field = await selector.boundingBox();
        expect(field.y - textBottom).toBeGreaterThanOrEqual(8);
    }
});

test('@full shares a single Birmingham Cavern lineup across both views, with independently collapsible venue lists', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.state.username = 'Birmingham Cavern';
    mockJellyfin.state.isAdmin = false;
    mockJellyfin.state.resourceLibrary = {
        documents: [{ Id: 'brief', Name: 'DJ Briefing', Path: '/docs/DJ Briefing.pdf' }],
        id: 'documents',
        name: documentsTitle,
    };
    await page.clock.install({ time: new Date('2026-11-27T12:00:00Z') });
    const calls = [];
    let name = 'Afternoon set';
    await page.route(feed, async (route) => {
        calls.push(new URL(route.request().url()).searchParams.get('venue'));
        await route.fulfill({
            json: { data: [event(birmingham, name, '2026-11-27T14:00:00+00:00')], success: true },
        });
    });
    await login(page, { username: 'Birmingham Cavern' });
    const left = page.locator('#left-sidebar');
    const docs = left.getByRole('button', { exact: true, name: documentsTitle });
    const music = left.getByRole('button', { exact: true, name: musicTitle });
    const album = left.getByRole('link', { name: /^Automation Album\b/ });
    await expect(left.getByText('Afternoon set', { exact: false })).toBeVisible();
    await navigateTo(page, '/library/songs');
    await getSongCell(page, 'Automation Track 1').dblclick();
    await page.getByRole('button', { name: 'View queue' }).click();
    const right = page.locator('#sidebar-queue');
    await expect(right).toBeVisible();
    await expect(right.getByRole('button', { name: documentsTitle })).toHaveCount(0);
    await expect(right.getByRole('button', { name: musicTitle })).toHaveCount(0);
    await expect(docs).toBeVisible();
    await expect(music).toBeVisible();
    await expect(album).toBeVisible();
    expect((await docs.boundingBox()).y).toBeGreaterThan((await album.boundingBox()).y);
    expect((await music.boundingBox()).y).toBeGreaterThan((await docs.boundingBox()).y);
    await docs.click();
    await expect(left.getByRole('button', { name: 'DJ Briefing' })).toBeHidden();
    await expect(left.getByText('Afternoon set', { exact: false })).toBeVisible();
    await music.focus();
    await page.keyboard.press('Enter');
    await expect(music).toHaveAttribute('aria-expanded', 'false');
    await docs.click();
    await expect(left.getByRole('button', { name: 'DJ Briefing' })).toBeVisible();
    await page.getByRole('link', { exact: true, name: 'Live music' }).click();
    const table = page.getByRole('table', { name: 'Birmingham · Friday, 27 November 2026' });
    await expect(table).toContainText('14:00');
    expect(calls).toEqual([birmingham]);
    name = 'Revised set';
    await page.getByRole('button', { name: 'Refresh lineup' }).click();
    await expect(table).toContainText(name);
    await music.click();
    await expect(left.getByText(name, { exact: false })).toBeVisible();
    await expect(left.getByRole('combobox', { name: 'Choose venue' })).toHaveCount(0);
    await expect(
        page.locator('.media-player').getByRole('button', { exact: true, name: 'Pause' }),
    ).toBeVisible();
    expect(calls).toEqual([birmingham, birmingham]);
});

test('@full browses venue dates independently of the sidebar using one feed', async ({
    mockJellyfin,
    page,
}) => {
    mockJellyfin.state.username = 'York';
    mockJellyfin.state.isAdmin = false;
    await page.clock.install({ time: new Date('2026-11-28T03:55:00Z') });
    let requests = 0;
    await page.route(feed, async (route) => {
        requests++;
        await route.fulfill({
            json: {
                data: [
                    event(york, 'Friday encore', '2026-11-28T03:00:00Z'),
                    event(york, 'Saturday band', '2026-11-28T18:00:00Z', 2),
                    event(york, 'Sunday singer', '2026-11-29T15:00:00Z', 3),
                ],
                success: true,
            },
        });
    });
    await login(page, { username: 'York' });
    const sidebar = page.locator('#left-sidebar');
    await expect(sidebar).toContainText('Friday encore');
    await navigateTo(page, '/live-music');
    const today = page.getByRole('button', { exact: true, name: 'Today' });
    const tomorrow = page.getByRole('button', { exact: true, name: 'Tomorrow' });
    const datePicker = page.getByRole('textbox', { name: 'Choose date…' });
    const table = page.getByRole('table', { name: /^York ·/ });
    await expect(today).toHaveAttribute('aria-pressed', 'true');
    await expect(table).toContainText('Friday encore');
    await tomorrow.click();
    await expect(table).toContainText('Saturday band');
    await expect(sidebar).toContainText('Friday encore');
    await expect(sidebar.getByRole('button', { name: 'Tomorrow' })).toHaveCount(0);
    expect(requests).toBe(1);

    await page.clock.fastForward(5 * 60_000);
    await expect(sidebar).toContainText('Saturday band');
    await expect(table).toContainText('Sunday singer');
    await datePicker.click();
    await page.getByRole('button', { exact: true, name: '30 November 2026' }).click();
    await expect(
        page.getByText('No live music listed for York on Monday, 30 November 2026.'),
    ).toBeVisible();
    await expect(sidebar).toContainText('Saturday band');
    await datePicker.click();
    await page.getByRole('button', { exact: true, name: '29 November 2026' }).click();
    await expect(table).toContainText('Sunday singer');
    await today.click();
    await expect(table).toContainText('Saturday band');
    expect(requests).toBe(2);
});

test('@full Admin remembers the chosen venue, uses its saved lineup offline and rolls over at 04:00', async ({
    page,
}) => {
    await page.clock.install({ time: new Date('2026-11-28T03:55:00Z') });
    let failing = false;
    const calls = [];
    await page.route(feed, async (route) => {
        calls.push(new URL(route.request().url()).searchParams.get('venue'));
        if (failing) return route.fulfill({ body: '', status: 503 });
        return route.fulfill({
            json: {
                data: [
                    event(york, 'Late set', '2026-11-28T02:00:00+00:00'),
                    event(york, 'Saturday set', '2026-11-28T18:00:00+00:00', 2),
                ],
                success: true,
            },
        });
    });
    await login(page);
    const sidebar = page.locator('#left-sidebar');
    await sidebar.getByLabel('Choose venue', { exact: true }).click();
    expect(calls).toEqual([]);
    await page.getByRole('option', { exact: true, name: 'York' }).click();
    await expect(sidebar).toContainText('Late set');
    failing = true;
    await page.reload();
    await expect(sidebar).toContainText('Showing the saved lineup');
    await expect(sidebar).toContainText('Late set');
    await expect(sidebar).not.toContainText('Saturday set');
    await page.clock.fastForward(5 * 60_000);
    await expect(sidebar).toContainText('The lineup is unavailable');
    await expect(sidebar).not.toContainText('Late set');
    failing = false;
    await sidebar.getByRole('button', { exact: true, name: 'Refresh' }).click();
    await expect(sidebar).toContainText('Saturday set');
    expect(calls).toEqual([york, york, york, york]);
    await sidebar.getByLabel('Choose venue', { exact: true }).click();
    await page.getByRole('option', { exact: true, name: 'Birmingham' }).click();
    await expect(sidebar).toContainText('No live music listed for this day');
    await expect(sidebar).not.toContainText('Saturday set');
    expect(calls.at(-1)).toBe(birmingham);
});
