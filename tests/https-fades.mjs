// Standalone acceptance test for the disposable HttpsLab. Never use an installed player profile.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
    getSongCell,
    launchKatiesAmp,
    navigateTo,
    packageVersion,
} from './electron/fixtures/katiesamp-test.mjs';

const [, , address, pin, folder] = process.argv;
assert.ok(
    /^(?:127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/.test(
        address,
    ),
);
assert.ok(/^[0-9a-f]{64}$/i.test(pin));
assert.ok(!process.env.KATIESAMP_EXECUTABLE_PATH);
const url = 'https://' + address + ':49383';
const password = createHmac('sha256', await readFile(join(folder, 'fixture.bin')))
    .update(Buffer.from(pin, 'hex'))
    .digest('hex')
    .toUpperCase();
const userDataDirectory = await mkdtemp(join(tmpdir(), 'katiesamp-https-test-'));
const launch = () => launchKatiesAmp({ mockJellyfin: { url }, userDataDirectory });
const waitFor = async (f) => {
    for (let i = 0; i < 70; i++) {
        if (await f()) return;
        await delay(300);
    }
    throw new Error('Expected test data did not arrive');
};
let app;
let stage = 'launching isolated player';
try {
    app = await launch();
    await app.evaluate(
        ({ session }, { address, pin }) => {
            // Trust only this session's private certificate and address. Other hosts use normal verification.
            session.defaultSession.setCertificateVerifyProc((req, done) => {
                if (req.hostname !== address) return done(-3);
                const pem = req.certificate.data.replace(/-----[^-]+-----|\s/g, '');
                const now = Date.now() / 1000;
                if (req.certificate.validStart > now || req.certificate.validExpiry < now)
                    return done(-2);
                globalThis.crypto.subtle.digest('SHA-256', Buffer.from(pem, 'base64')).then(
                    (bytes) =>
                        done(Buffer.from(bytes).toString('hex') === pin.toLowerCase() ? 0 : -2),
                    () => done(-2),
                );
            });
        },
        { address, pin },
    );
    const page = await app.firstWindow();
    page.on('requestfailed', (req) => {
        if (req.url().startsWith(url + '/') && req.failure()?.errorText !== 'net::ERR_ABORTED')
            console.log('HTTPS request failed', req.failure()?.errorText);
    });
    await page.waitForLoadState('domcontentloaded');
    await page.evaluate((v) => localStorage.setItem('version', JSON.stringify(v)), packageVersion);
    const requests = [];
    page.on('response', (res) => {
        if (res.url() === url + '/KatiesAmp/SmartFades') requests.push(res.status());
    });
    stage = 'verifying the pinned temporary certificate';
    const info = await page.evaluate(async (base) => {
        const r = await fetch(base + '/System/Info/Public', {
            redirect: 'error',
            signal: AbortSignal.timeout(9000),
        });
        const body = await r.json();
        return [body.ServerName, body.Version];
    }, url);
    assert.deepEqual(info, ['KatiesAmp HTTPS Lab', '10.11.11']);
    console.log('PASS authenticated test server identity using its pinned TLS certificate');
    stage = 'signing into the temporary test venue';
    await page.getByLabel('Username').fill('TestVenue');
    await page.getByRole('textbox', { name: 'Password' }).fill(password);
    await page.getByRole('button', { name: /^(Add|Login)$/ }).click();
    await page.getByRole('heading', { level: 1, name: 'KatiesAmp' }).waitFor({ timeout: 18000 });
    await page
        .getByRole('button', { name: 'Dismiss' })
        .click({ timeout: 2000 })
        .catch(() => {});
    stage = 'automatic Smart Fades discovery';
    await waitFor(() => requests.includes(200));
    const request = await page.evaluate(async (base) => {
        const { currentServer: s } = JSON.parse(localStorage.getItem('store_authentication')).state;
        if (s.url.replace(/\/$/, '') !== base || s.isAdmin) throw Error('Wrong profile');
        const headers = { 'X-Emby-Token': s.credential };
        const get = async (path) =>
            (await fetch(base + path, { headers, redirect: 'error' })).json();
        const data = await get('/KatiesAmp/SmartFades');
        if (
            data.items.length !== 1 ||
            data.userId !== s.userId ||
            Object.keys(data.byHash).length !== 1
        )
            throw Error('Expected one scoped analysis');
        const item = data.items[0];
        const edge = data.byHash[item.hash];
        if (!item.protectIntro || !edge.intro.length || !edge.tail.length)
            throw Error('Missing analysis');
        const tracks = await get('/Items?Recursive=true&IncludeItemTypes=Audio');
        if (
            tracks.Items.length !== 1 ||
            tracks.Items[0].Id !== item.id ||
            tracks.Items[0].Name !== 'Fixture A'
        )
            throw Error('Unexpected library');
        return {
            duration: edge.duration * 1000,
            id: item.id,
            serverId: s.id,
            serverUrl: s.url,
            size: edge.size,
            userId: s.userId,
        };
    }, url);
    const protectedTrack = (win, offline) =>
        win.evaluate(
            async (q) => {
                const entry = await window.api.offline.fadeRecording(q);
                return !!(
                    entry?.protectIntro &&
                    entry?.edges?.intro?.length &&
                    entry.edges.tail.length
                );
            },
            { ...request, offline },
        );
    await waitFor(() => protectedTrack(page, false));
    console.log('PASS automatic HTTPS sync, library restriction and Protect Intro for streaming');
    stage = 'downloading the synthetic test file';
    await navigateTo(page, '/library/songs');
    const song = getSongCell(page, 'Fixture A');
    await song.click({ button: 'right', timeout: 15000 });
    await page.getByText('Download for offline use', { exact: true }).click({ timeout: 5000 });
    await waitFor(() => protectedTrack(page, true));
    await waitFor(() => requests.includes(304));
    console.log('PASS offline file hash, Protect Intro and post-download HTTP 304');
    await app.close();
    app = undefined;
    stage = 'offline restart';
    app = await launch();
    const offline = await app.firstWindow();
    await offline.context().setOffline(true);
    await offline.waitForLoadState('domcontentloaded');
    await waitFor(() => protectedTrack(offline, true));
    assert.equal(await offline.evaluate(() => window.api.offline.pairingStatus().paired), false);
    console.log('PASS offline desktop restart with no Companion pairing');
} catch (e) {
    console.error(
        'Test failed while ' + stage + '.',
        e.name,
        e.message.split('\n')[0].replace(/[a-f0-9]{32,}/gi, '[redacted]'),
    );
    process.exitCode = 1;
} finally {
    await app?.close().catch(() => {});
    await rm(userDataDirectory, { force: true, maxRetries: 6, recursive: true, retryDelay: 350 });
}
