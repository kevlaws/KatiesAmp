import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('Jellyfin cache isolates accounts, applies changes atomically and works on an offline restart', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'katiesamp-jellyfin-test-'));
    t.after(() => rm(directory, { force: true, recursive: true }));
    globalThis.jellyfinTestApp = {
        getPath: () => directory,
        getVersion: () => '1.20.0',
        isPackaged: true,
        whenReady: () => Promise.resolve(),
    };
    const hooks = registerHooks({
        resolve(s, c, next) {
            if (s === 'electron')
                return {
                    shortCircuit: true,
                    url: 'data:text/javascript,export const app=globalThis.jellyfinTestApp,safeStorage={}',
                };
            if (s === './companion-transport')
                return {
                    shortCircuit: true,
                    url: 'data:text/javascript,export const companionRequest=null,parseCompanionPairing=null',
                };
            return next(s, c);
        },
    });
    t.after(() => {
        hooks.deregister();
        delete globalThis.jellyfinTestApp;
    });
    const path = '../src/main/features/core/offline/smart-fades.ts';
    const app = await import(path + '?automatic');
    const real = process.env.KATIESAMP_SYNTHETIC_FADE_FIXTURE;
    const file = join(directory, 'download');
    await writeFile(file, real ? await readFile(join(real, 'music/A/A.mp3')) : 'synthetic bytes');
    const hash = createHash('sha256')
        .update(await readFile(file))
        .digest('hex');
    const full = real
        ? JSON.parse(await readFile(join(real, 'snapshot.json'), 'utf8'))
        : {
              byHash: {
                  [hash]: { duration: 180, intro: [-22], size: 15, tail: [-25], version: 1 },
              },
              items: [{ hash, id: 'b'.repeat(32), protectIntro: true, stamp: 'c'.repeat(64) }],
              revision: '1'.repeat(64),
              userId: 'a'.repeat(32),
              version: 1,
          };
    const delta = real
        ? JSON.parse(await readFile(join(real, 'delta.json'), 'utf8'))
        : {
              ...full,
              baseRevision: full.revision,
              byHash: {},
              items: full.items.map((item) => ({ ...item, protectIntro: false })),
              revision: '2'.repeat(64),
          };
    const scope = {
        serverId: 'fixture',
        serverUrl: 'https://test.invalid/jellyfin',
        userId: full.userId,
    };
    const request = {
        ...scope,
        duration: full.byHash[hash].duration * 1000,
        id: full.items[0].id,
        offline: false,
        size: full.byHash[hash].size,
    };
    const apply = (data) =>
        app.syncJellyfinFades(scope, { body: JSON.stringify(data), kind: 'changed' });
    assert.equal(app.pairingStatus().paired, false);
    assert.equal((await apply(full)).count, 1);
    const local = async () => file;
    assert.equal((await app.resolveFade(request, local)).protectIntro, true);
    assert.equal(await app.resolveFade({ ...request, size: 999 }, local), null);
    assert.equal(await app.resolveFade({ ...request, userId: 'f'.repeat(32) }, local), null);
    assert.equal(await app.resolveFade({ ...request, serverId: 'other' }, local), null);
    assert.equal((await apply(delta)).revision, delta.revision);
    await assert.rejects(apply({ ...full, byHash: {} }));
    await assert.rejects(apply({ ...full, userId: '0'.repeat(32) }));
    await assert.rejects(apply({ ...delta, baseRevision: 'd'.repeat(64) }));
    assert.equal((await app.resolveFade(request, local)).protectIntro, false);
    const cold = await import(path + '?offline');
    assert.equal((await cold.syncJellyfinFades(scope)).revision, delta.revision);
    const offline = { ...request, offline: true };
    assert.equal((await cold.resolveFade(offline, local)).hash, hash);
    assert.equal((await cold.resolveFade(offline, local)).protectIntro, false);
    await writeFile(file, 'replaced file');
    assert.equal(await cold.resolveFade(offline, local), null);
    await cold.syncJellyfinFades(scope, { kind: 'denied' });
    assert.equal(await cold.resolveFade(request, local), null);
    const revoked = await import(path + '?revoked');
    assert.deepEqual(await revoked.syncJellyfinFades(scope), { count: 0, denied: true });
    assert.equal(await revoked.resolveFade(request, local), null);
});
