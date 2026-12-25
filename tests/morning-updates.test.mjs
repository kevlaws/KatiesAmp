import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createMorningUpdates, updateWindow } from '../src/main/morning-updates.ts';

const plan = {
    date: '2026-12-24',
    id: 'aa02ecc0-0f15-47fd-843e-089ec1833562',
    sha256: 'c'.repeat(64),
    version: '1.22.7',
};
const today = (h, m) => new Date(2026, 11, 24, h, m);
const flush = () => new Promise((resolve) => setImmediate(resolve));
function make() {
    const testState = {
        attempts: [],
        block: undefined,
        busy: undefined,
        downloads: 0,
        installs: 0,
        now: today(7, 30),
    };
    const env = {
        attempted: (id) => testState.attempts.includes(id),
        block: () => testState.block,
        busy: () => testState.busy,
        markAttempt: (id) => testState.attempts.push(id),
        now: () => testState.now,
        prepare: async (_p, signal) => {
            testState.downloads++;
            testState.signal = signal;
            if (testState.fail) throw new Error(testState.fail);
            return async () => {
                if (testState.denyInstall) throw new Error('Access denied');
                testState.installs++;
            };
        },
        version: '1.22.6',
    };
    const instance = createMorningUpdates(env);
    const tick = (approval = plan, playing = false) =>
        instance.receive('admin', approval, instance.report(), playing);
    return { env, instance, testState, tick };
}
test('07:30 staging, stable per-device 08:00 to 08:14 slots and no catch-up during trading', () => {
    const slots = new Set();
    for (let i = 0; i < 100; i++) {
        const device = 'device-' + i;
        assert.equal(updateWindow(today(7, 29), device, plan.date), 'closed');
        assert.equal(updateWindow(today(7, 30), device, plan.date), 'prepare');
        assert.equal(updateWindow(today(7, 59), device, plan.date), 'prepare');
        assert.equal(updateWindow(today(8, 14), device, plan.date), 'install');
        assert.equal(updateWindow(today(8, 15), device, plan.date), 'closed');
        assert.equal(updateWindow(today(8, 14), device, '2026-12-25'), 'closed');
        const slot = Array.from({ length: 15 }, (_, i) => i).find(
            (m) => updateWindow(today(8, m), device, plan.date) === 'install',
        );
        slots.add(slot);
        assert.equal(updateWindow(new Date(2026, 11, 25, 8, slot), device, plan.date), 'install');
    }
    assert.ok(slots.size >= 12);
});
test('a fresh matching approval is mandatory and a silent restart happens once', async () => {
    const { env, instance, testState: s, tick } = make();
    tick();
    tick();
    await flush();
    assert.equal(s.downloads, 1);
    tick();
    assert.equal(instance.report().status, 'ready');
    s.now = today(8, 14);
    tick();
    assert.equal(s.installs, 0);
    assert.equal(instance.report().status, 'installing');
    tick();
    tick();
    assert.equal(s.installs, 1);
    const retry = createMorningUpdates(env);
    retry.receive('admin', plan, retry.report(), false);
    assert.equal(retry.report().reason, 'unconfirmed');
});
test('a pause, revoked approval, new version or late download never starts an installer', async () => {
    const { instance, testState: s, tick } = make();
    tick();
    tick(null);
    await flush();
    assert.ok(s.signal.aborted);
    tick();
    await flush();
    s.now = today(8, 14);
    tick();
    tick({ ...plan, id: '0'.repeat(36) });
    await flush();
    tick();
    s.now = today(8, 15);
    tick();
    await flush();
    tick();
    assert.equal(s.installs, 0);
    assert.equal(instance.report().status, 'scheduled');
});
test('manual playback, remote play, or a library write immediately before install postpones it', async () => {
    const { instance, testState: s, tick } = make();
    tick();
    await flush();
    s.now = today(8, 14);
    tick();
    for (const block of ['downloads', 'playback']) {
        s.busy = block;
        tick();
        assert.equal(instance.report().reason, block);
        s.busy = undefined;
        tick();
    }
    tick(plan, true);
    assert.equal(s.installs, 0);
    s.now = today(12, 0);
    tick();
    assert.equal(s.installs, 0);
    s.now = new Date(2026, 11, 25, 8, 14);
    tick();
    tick();
    assert.equal(s.installs, 1);
});
test('malformed, disabled, prerelease, current, older and unauthorised versions do not download', () => {
    const { testState: s, tick } = make();
    for (const p of [
        null,
        {},
        { ...plan, date: '2026-02-31' },
        { ...plan, sha256: 'bad' },
        { ...plan, version: '1.22.6' },
        { ...plan, version: '1.22.5' },
        { ...plan, version: '1.22.8-beta.1' },
    ])
        tick(p);
    for (const block of ['disabled', 'channel', 'permissions']) {
        s.block = block;
        tick();
    }
    assert.equal(s.downloads, 0);
});
test('failed validation is held until a fresh approval', async () => {
    const { instance, testState: s, tick } = make();
    s.fail = 'hash';
    tick();
    await flush();
    tick();
    assert.equal(s.downloads, 1);
    assert.equal(instance.report().reason, 'verification');
    s.fail = undefined;
    tick({ ...plan, id: '1'.repeat(36) });
    await flush();
    assert.equal(instance.report().status, 'ready');
});
test('Windows refusing to start the installer reports a failure without a restart loop', async () => {
    const { instance, testState: s, tick } = make();
    s.denyInstall = true;
    s.now = today(8, 14);
    tick();
    await flush();
    tick();
    tick();
    await flush();
    tick();
    assert.equal(instance.report().status, 'failed');
    assert.equal(instance.report().reason, 'install');
    assert.equal(s.installs, 0);
    assert.equal(s.attempts.length, 1);
});
test('both feeds use the player repository and stable releases never opt into beta', () => {
    for (const [name, channel] of [
        ['electron-builder.yml', 'latest'],
        ['electron-builder-beta.yml', 'beta'],
    ]) {
        const file = readFileSync(new URL('../' + name, import.meta.url), 'utf8');
        assert.match(file, /owner: kevlaws\s+repo: KatiesAmp/);
        assert.ok(file.includes('channel: ' + channel));
    }
});

test('custom scheduled times prepare early, install only after the chosen instant and require fresh acknowledgement', async () => {
    const { instance, testState: s, tick } = make();
    const at = new Date(2026, 11, 24, 15, 45).getTime();
    const custom = { ...plan, at, expiresAt: at + 900000, mode: 'scheduled' };
    assert.equal(instance.report().timing, 2);
    s.now = new Date(at - 1800001);
    tick(custom);
    assert.equal(s.downloads, 0);
    s.now = new Date(at - 1800000);
    tick(custom);
    await flush();
    tick(custom);
    assert.equal(s.downloads, 1);
    assert.equal(instance.report().status, 'ready');
    s.now = new Date(at - 1);
    tick(custom);
    assert.equal(s.installs, 0);
    s.now = new Date(at);
    tick(custom, true);
    assert.equal(s.installs, 0);
    s.busy = 'downloads';
    tick(custom);
    assert.equal(s.installs, 0);
    s.busy = undefined;
    tick(custom);
    assert.equal(s.installs, 0);
    assert.equal(instance.report().status, 'installing');
    tick(custom);
    assert.equal(s.installs, 1);
});

test('confirmed immediate plans can restart during music but never during writes or other updates', async () => {
    const { instance, testState: s, tick } = make();
    s.now = today(15, 0);
    const at = s.now.getTime();
    const immediate = { ...plan, at, expiresAt: at + 900000, mode: 'now' };
    tick(immediate, true);
    await flush();
    s.busy = 'downloads';
    tick(immediate, true);
    tick(immediate, true);
    assert.equal(s.installs, 0);
    assert.equal(instance.report().reason, 'downloads');
    s.busy = 'playback';
    tick(immediate, true);
    assert.equal(s.installs, 0);
    instance.receive('admin', immediate, instance.report(), true, true);
    assert.equal(s.installs, 0);
    tick(immediate, true);
    assert.equal(s.installs, 0);
    tick(immediate, true);
    assert.equal(s.installs, 1);
});

test('expired or revoked immediate plans cannot install later, including after staging', async () => {
    for (const revoke of [false, true]) {
        const { instance, testState: s, tick } = make();
        const at = s.now.getTime(),
            immediate = { ...plan, at, expiresAt: at + 900000, mode: 'now' };
        tick(immediate);
        await flush();
        if (revoke) tick(null);
        else {
            s.now = new Date(at + 900000);
            tick(immediate);
        }
        assert.equal(s.installs, 0);
        assert.ok(s.signal.aborted);
        assert.equal(instance.report().status, revoke ? 'idle' : 'failed');
        if (!revoke) assert.equal(instance.report().reason, 'window');
    }
});

test('extended schedules reject unknown modes or incomplete/unbounded windows', () => {
    const { testState: s, tick } = make();
    const at = s.now.getTime();
    for (const extra of [
        { at, expiresAt: at + 900000, mode: 'later' },
        { at, mode: 'now' },
        { at, expiresAt: at + 900001, mode: 'now' },
        { at, expiresAt: at + 900000 },
        { at: 'bad', expiresAt: at + 900000, mode: 'scheduled' },
    ])
        tick({ ...plan, ...extra });
    assert.equal(s.downloads, 0);
});
