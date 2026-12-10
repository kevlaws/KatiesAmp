import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
    planSmartTransition,
    protectedOutroGain,
} from '../src/renderer/features/player/audio-player/utils/smart-transition.ts';

const bins = (count, level) => Array(count).fill(level);
const ending = { duration: 120, intro: [], tail: [...bins(180, -20), ...bins(100, -55)] };
const opening = { duration: 180, intro: bins(280, -20) };

test('hard endings, protected openings and missing analysis use the final decay', () => {
    assert.equal(planSmartTransition(ending, opening).overlap, 10.1);
    const protectedIntro = planSmartTransition(ending, { ...opening, protect: true });
    assert.deepEqual(protectedIntro, { overlap: 10, protected: true, tightEntry: true });
    const quietVocal = { ...opening, intro: [...bins(10, -32), ...bins(270, -25)] };
    assert.equal(planSmartTransition(ending, quietVocal).protected, true);
    assert.equal(planSmartTransition(ending, { duration: 150 }).overlap, 10);
    assert.equal(planSmartTransition(ending, { duration: 150, protect: true }).overlap, 0);
    assert.equal(planSmartTransition(undefined, opening).overlap, 0);
    assert.equal(planSmartTransition(ending, opening, 3).overlap, 3);
    assert.ok(planSmartTransition(ending, { ...opening, duration: 4 }).overlap <= 2);
});

test('a protected intro reaches the audible part of a long fade before the outgoing level drops', () => {
    const fade = Array.from({ length: 200 }, (_, i) => -18 - i * 0.28);
    const tail = [...bins(80, -18), ...fade];
    const intro = [...bins(14, -90), ...bins(266, -20)];
    const plan = planSmartTransition(
        { duration: 225, intro: [], tail },
        { duration: 143, intro, protect: true },
    );
    assert.equal(plan.protected, true);
    assert.equal(plan.introOnset, 1.4);
    const firstAudibleBin = tail.length - Math.round((plan.overlap - plan.introOnset) * 10);
    assert.ok(tail[firstAudibleBin] > -28 && tail[firstAudibleBin] < -24);
    assert.equal(protectedOutroGain(1.3, plan.introOnset), 1);
    assert.ok(Math.abs(20 * Math.log10(protectedOutroGain(1.7, plan.introOnset)) + 9) < 0.001);
    const lateHit = tail.with(-6, -15);
    const hardEnding = planSmartTransition(
        { duration: 225, intro: [], tail: lateHit },
        { duration: 143, intro, protect: true },
    );
    assert.equal(hardEnding.overlap, 1.9);
    assert.equal(
        planSmartTransition(
            { duration: 225, intro: [], tail },
            { duration: 143, intro, protect: true },
            5,
        ).overlap,
        5,
    );
});

test('only paired beta builds read Companion and the exact offline bytes survive a restart', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'katiesamp-fade-test-'));
    t.after(() => rm(directory, { force: true, recursive: true }));
    const mediaUrl = 'http://library.test';
    const endpoint = 'http://127.0.0.1:47831';
    const file = join(directory, 'download');
    await writeFile(file, 'existing-copy');
    const hash = createHash('sha256')
        .update(await readFile(file))
        .digest('hex');
    const edges = {
        duration: 180,
        intro: bins(40, -30),
        size: 13,
        tail: bins(40, -35),
        version: 1,
    };
    const app = {
        getPath: () => directory,
        getVersion: () => '1.0.0',
        isPackaged: true,
        whenReady: () => Promise.resolve(),
    };
    globalThis.fadeTestApp = app;
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (specifier === './companion-transport')
                return next('./companion-transport.ts', context);
            return specifier === 'electron'
                ? {
                      shortCircuit: true,
                      url: 'data:text/javascript,export const app=globalThis.fadeTestApp;export const safeStorage={}',
                  }
                : next(specifier, context);
        },
    });
    t.after(() => {
        hooks.deregister();
        delete globalThis.fadeTestApp;
    });
    Object.assign(process.env, {
        KATIESAMP_FADE_COMPANION: endpoint,
        KATIESAMP_FADE_MEDIA_URL: mediaUrl,
        KATIESAMP_FADE_READER: 'synthetic-reader',
        KATIESAMP_FADE_SERVER_UUID: 'test-server',
    });
    let online = true;
    let protectIntro = true;
    let tick;
    t.mock.method(globalThis, 'setInterval', (fn) => {
        tick = fn;
        return { unref: () => undefined };
    });
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url.origin, endpoint);
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.Authorization, 'Bearer synthetic-reader');
        if (!online) throw new Error('Offline');
        return Response.json({
            items: [
                {
                    track: {
                        analysis: { smartFades: edges },
                        availability: 'available',
                        contentSha256: hash,
                        externalReferences: [{ itemId: 'song', serverId: 'test-server' }],
                        id: 'companion-id',
                        protectIntro,
                    },
                    type: 'upsert',
                },
            ],
            nextCursor: String(protectIntro),
        });
    });
    const bridge = '../src/main/features/core/offline/smart-fades.ts';
    assert.equal((await import(bridge + '?stable')).companionFadesEnabled, false);
    assert.equal(tick, undefined);
    app.getVersion = () => '1.0.0-beta.1';
    const { resolveFade } = await import(bridge + '?beta');
    const request = {
        duration: 180000,
        id: 'song',
        offline: false,
        serverId: 'player-server',
        serverUrl: mediaUrl,
        size: 13,
    };
    async function waitForChoice(expected) {
        for (let i = 0; i < 150; i++) {
            const result = await resolveFade(request, async () => undefined);
            if (result?.protectIntro === expected) return result;
            await delay(15);
        }
        assert.fail('Timed out waiting for changed intro protection');
    }
    assert.equal((await waitForChoice(true)).hash, hash);
    assert.deepEqual(await resolveFade({ ...request, size: 14 }, async () => undefined), {
        hash: null,
        protectIntro: true,
    });
    protectIntro = false;
    tick();
    assert.equal((await waitForChoice(false)).hash, hash);
    online = false;
    const restarted = await import(bridge + '?offline');
    const offline = { ...request, offline: true };
    assert.equal((await restarted.resolveFade(offline, async () => file)).hash, hash);
    await writeFile(file, 'replaced-copy');
    assert.equal(await restarted.resolveFade(offline, async () => file), null);
    assert.equal(
        await restarted.resolveFade(
            { ...offline, serverUrl: 'http://different.test' },
            async () => file,
        ),
        null,
    );
});
