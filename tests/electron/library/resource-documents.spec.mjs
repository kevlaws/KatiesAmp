import { expect, getSongCell, login, navigateTo, test } from '../fixtures/katiesamp-test.mjs';

// A real PDF with a solid page colour so we can verify what Electron displayed.
const guidePdf = (colour) => {
    const fill = `${colour} rg 0 0 400 400 re f\n`;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << >> /Contents 4 0 R >>',
        `<< /Length ${fill.length} >>\nstream\n${fill}endstream`,
    ];
    let pdf = '%PDF-1.7\n';
    let table = 'xref\n0 5\n0000000000 65535 f \n';
    objects.forEach((object, index) => {
        table += `${String(pdf.length).padStart(10, '0')} 00000 n \n`;
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    return Buffer.from(
        `${pdf}${table}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
    );
};

// Record the first visible bounds, including any window that disappears before an assertion.
const watchForExternalViewer = (electronApp) =>
    electronApp.evaluate(({ app, BrowserWindow, shell }) => {
        const [player] = BrowserWindow.getAllWindows();
        const state = (globalThis.resources = { launches: [], player, shown: [] });
        // Opening the OS reader would reuse its last screen, potentially the public one.
        shell.openPath = shell.openExternal = async (path) => {
            state.launches.push(path);
            return '';
        };
        app.on('browser-window-created', (_, win) => {
            if (win.isVisible()) state.shown.push(win.getBounds());
            win.on('show', () => state.shown.push(win.getBounds()));
            if (state.misplaced) {
                // Model the OS ignoring the requested position before first show.
                win.getBounds = () => state.misplaced;
            }
        });
        state.guide = () => BrowserWindow.getAllWindows().find((win) => win !== player);
    });

const pdfColour = (electronApp) =>
    electronApp.evaluate(async () => {
        const pdf = globalThis.resources.guide();
        if (!pdf) return null;
        if (!pdf.isVisible() || pdf.webContents.isLoading()) return 'loading';
        const { width } = pdf.getContentBounds();
        // A new window may not yet have painted its first frame.
        const image = await pdf.webContents
            .capturePage({
                height: 1,
                width: 1,
                x: Math.floor(width * 0.75),
                y: 96,
            })
            .catch(() => null);
        if (!image) return 'painting';
        return [...image.toBitmap().subarray(0, 3)].reverse();
    });

const guideClosed = (electronApp) => electronApp.evaluate(() => !globalThis.resources.guide());

const closeGuide = async (electronApp) => {
    await electronApp.evaluate(() => globalThis.resources.guide().close());
    await expect.poll(() => guideClosed(electronApp)).toBe(true);
};

test('@full lists shared resource PDFs and opens the latest copy without interrupting playback', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    const guide = {
        bytes: guidePdf('1 0 0'),
        Id: 'resource-music-guide',
        Name: 'Venue Music Guide',
        Path: '/resources/Venue Music Guide.PDF',
    };
    mockJellyfin.state.resourceLibrary = {
        documents: [
            guide,
            {
                Id: 'resource-book',
                Name: 'EPUB example',
                Path: '/resources/Other.epub',
            },
        ],
        id: 'venue-resources',
        name: 'Music & DJ Resources',
    };
    mockJellyfin.setSongDuration('song-1', 90);
    await watchForExternalViewer(electronApp);
    await login(page);
    const sidebar = page.locator('#left-sidebar');
    const album = sidebar.getByRole('link', { exact: true, name: 'Automation Album' });
    const resources = sidebar.getByRole('region', { name: 'Music & DJ Resources' });
    const openGuide = resources.getByRole('button', { name: guide.Name });
    await expect(openGuide).toBeInViewport();
    expect((await resources.boundingBox()).y).toBeGreaterThan((await album.boundingBox()).y);
    await expect(resources.getByText('EPUB example')).toHaveCount(0);

    await navigateTo(page, '/library/songs');
    await getSongCell(page, 'Automation Track 1').dblclick();
    const playerBar = page.locator('.media-player');
    const pause = playerBar.getByRole('button', { exact: true, name: 'Pause' });
    await expect(pause).toBeVisible();

    await page.waitForFunction(() =>
        [...document.querySelectorAll('audio')].some(
            (audio) => !audio.paused && audio.currentTime > 0.2,
        ),
    );
    const playback = await page.evaluateHandle(() => {
        const audio = [...document.querySelectorAll('audio')].find((element) => !element.paused);
        const start = audio.currentTime;
        let interrupted = false;
        audio.addEventListener('pause', () => {
            interrupted = true;
        });
        return () => !interrupted && audio.currentTime > start + 0.1;
    });

    await openGuide.click();
    await expect.poll(() => pdfColour(electronApp)).toEqual([255, 0, 0]);
    expect(
        await electronApp.evaluate(() => {
            const { guide, player, shown } = globalThis.resources;
            const pdf = guide();
            return {
                independent: !pdf.getParentWindow() && !pdf.isModal() && !pdf.isAlwaysOnTop(),
                playerEnabled: player.isEnabled(),
                shown: shown.length,
            };
        }),
    ).toEqual({ independent: true, playerEnabled: true, shown: 1 });

    // Use real library and playback controls without closing the separate window.
    await electronApp.evaluate(() => globalThis.resources.player.focus());
    await sidebar.getByRole('link', { exact: true, name: 'Home' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'KatiesAmp' })).toBeVisible();
    await sidebar.getByRole('link', { exact: true, name: 'Tracks' }).click();
    await expect(getSongCell(page, 'Automation Track 2')).toBeVisible();
    await expect.poll(() => playback.evaluate((read) => read())).toBe(true);
    await pause.click();
    await playerBar.getByRole('button', { exact: true, name: 'Play' }).click();
    await expect(pause).toBeVisible();
    expect(await electronApp.evaluate(() => globalThis.resources.guide()?.isVisible())).toBe(true);
    await closeGuide(electronApp);

    guide.bytes = guidePdf('0 0 1');
    await electronApp.evaluate(() => globalThis.resources.player.maximize());
    await expect
        .poll(() => electronApp.evaluate(() => globalThis.resources.player.isMaximized()))
        .toBe(true);
    await openGuide.click();
    await expect.poll(() => pdfColour(electronApp)).toEqual([0, 0, 255]);
    await electronApp.evaluate(({ screen }) => {
        screen.emit('display-removed', {}, {});
    });
    await expect.poll(() => guideClosed(electronApp)).toBe(true);
    await expect(playerBar).toContainText('Automation Track 1');
    await expect(pause).toBeVisible();

    mockJellyfin.setDeniedItemIds([guide.Id]);
    await openGuide.click();
    await expect(page.getByText('Could not open the PDF.', { exact: false })).toBeVisible();
    expect(await guideClosed(electronApp)).toBe(true);
    expect(await electronApp.evaluate(() => globalThis.resources.launches)).toEqual([]);
});

test('@smoke confines every resource to the current player display and refuses a split window', async ({
    electronApp,
    mockJellyfin,
    page,
}) => {
    const names = ['DJ Guide', 'Mixing Desk Guide', 'KatiesAmp User Manual'];
    mockJellyfin.state.resourceLibrary = {
        documents: names.map((name, index) => ({
            bytes: guidePdf('0 1 0'),
            Id: `resource-${index}`,
            Name: name,
            Path: `/resources/${name}.pdf`,
        })),
        id: 'venue-resources',
        name: 'Music & DJ Resources',
    };
    await login(page);
    await watchForExternalViewer(electronApp);
    // Split the test desktop into two logical monitors. Native windows still use real bounds.
    const displays = await electronApp.evaluate(({ screen }) => {
        const { player } = globalThis.resources;
        const area = screen.getPrimaryDisplay().workArea;
        const width = Math.floor(area.width / 2);
        const screens = [0, 1].map((id) => {
            const bounds = { ...area, width, x: area.x + width * id };
            return { bounds, id, workArea: bounds };
        });
        screen.getAllDisplays = () => screens;
        screen.getPrimaryDisplay = () => screens[0];
        globalThis.resources.moveTo = (position) => {
            player.getContentBounds = () => ({
                ...area,
                width,
                x: area.x + Math.floor(width * position),
            });
            player.emit('move');
        };
        return screens.map((display) => display.bounds);
    });
    const moveTo = (position) =>
        electronApp.evaluate((_, x) => globalThis.resources.moveTo(x), position);
    const resources = page.getByRole('region', { name: 'Music & DJ Resources' });
    for (const [index, name] of names.entries()) {
        const side = index % 2;
        await moveTo(side);
        await resources.getByRole('button', { name }).click();
        await expect.poll(() => pdfColour(electronApp)).toEqual([0, 255, 0]);
        const shown = await electronApp.evaluate(() => globalThis.resources.shown);
        expect(shown).toHaveLength(index + 1);
        const bounds = shown.at(-1);
        const display = displays[side];
        expect(bounds.x).toBeGreaterThanOrEqual(display.x);
        expect(bounds.y).toBeGreaterThanOrEqual(display.y);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(display.x + display.width);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(display.y + display.height);
        const blocked = await electronApp.evaluate(
            (_, other) => {
                const guide = globalThis.resources.guide();
                const prevented = [];
                for (const event of ['will-move', 'will-resize']) {
                    guide.emit(event, { preventDefault: () => prevented.push(event) }, other);
                }
                return prevented;
            },
            displays[1 - side],
        );
        expect(blocked).toEqual(['will-move', 'will-resize']);
        await moveTo(1 - side);
        await expect.poll(() => guideClosed(electronApp)).toBe(true);
    }

    const warning = page.getByText(/Move KatiesAmp fully onto one screen/);
    await moveTo(0.5);
    await resources.getByRole('button', { name: names[0] }).click();
    await expect(warning).toBeVisible();
    await moveTo(0);
    await electronApp.evaluate((_, bounds) => {
        globalThis.resources.misplaced = bounds;
    }, displays[1]);
    await resources.getByRole('button', { name: names[1] }).click();
    await expect(warning).toHaveCount(2);
    expect(await guideClosed(electronApp)).toBe(true);
    expect(await electronApp.evaluate(() => globalThis.resources.shown)).toHaveLength(names.length);
    expect(await electronApp.evaluate(() => globalThis.resources.launches)).toEqual([]);
});

test('@full refreshes versioned PDF names after an hour with the app open', async ({
    mockJellyfin,
    page,
}) => {
    const library = {
        documents: [
            {
                Id: 'dj-briefing-v1',
                Name: 'DJ Briefing v1',
                Path: '/resources/DJ Briefing v1.pdf',
            },
        ],
        id: 'venue-resources',
        name: 'Music & DJ Resources',
    };
    mockJellyfin.state.resourceLibrary = library;
    await page.clock.install();
    await login(page);

    const resources = page.getByRole('region', { name: 'Music & DJ Resources' });
    const oldBriefing = resources.getByRole('button', { exact: true, name: 'DJ Briefing v1' });
    const newBriefing = resources.getByRole('button', { exact: true, name: 'DJ Briefing v2' });
    await expect(oldBriefing).toBeVisible();

    library.documents = [
        {
            Id: 'dj-briefing-v2',
            Name: 'DJ Briefing v2',
            Path: '/resources/DJ Briefing v2.pdf',
        },
    ];
    await page.clock.fastForward(59 * 60_000);
    expect(
        mockJellyfin.state.requests.filter((request) => request.query.IncludeItemTypes === 'Book'),
    ).toHaveLength(1);
    await expect(oldBriefing).toBeVisible();

    await page.clock.fastForward(60_000);
    await expect(newBriefing).toBeVisible();
    await expect(oldBriefing).toHaveCount(0);
    expect(
        mockJellyfin.state.requests.some((request) =>
            /^\/items\/dj-briefing-v[12]\/download$/i.test(request.pathname),
        ),
    ).toBe(false);
});
