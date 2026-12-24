import assert from 'node:assert/strict';
import test from 'node:test';

import {
    downloadReport,
    getDownloadHealth,
    getDownloadIssues,
} from '../src/renderer/features/offline/utils/download-health.ts';

test('download health counts distinct songs once, including deferred and partial collections, and isolates accounts', () => {
    const report = downloadReport('server', 'account');
    report.start();
    for (const id of ['a', 'b', 'c', 'a', 'deferred']) report.expect(id);
    report.record(['a', 'b', 'c'], {
        failed: true,
        pending: ['c'],
        removedSongIds: [],
        verified: ['a'],
    });
    report.record(['a'], { failed: false, pending: [], removedSongIds: [], verified: ['a'] });
    report.publish('retrying');
    const status = getDownloadHealth('server', 'account');
    assert.deepEqual(status, {
        checkedAt: status.checkedAt,
        current: 1,
        pending: 2,
        state: 'retrying',
        total: 4,
        unverified: 1,
    });
    assert.equal(getDownloadHealth('server', 'other'), undefined);
    assert.equal(getDownloadHealth('other', 'account'), undefined);
    report.start();
    assert.equal(getDownloadHealth('server', 'account').total, 0);
});

test('a finished check reports the next window until every pending track is accounted for', () => {
    const report = downloadReport('venue', 'player');
    report.start();
    const ids = ['a', 'b', 'c', 'd', 'e', 'replacement'];
    for (const id of ids) report.expect(id);
    report.record(ids, { pending: ['replacement'], verified: ids.slice(0, 5) });
    report.publish('complete');
    const result = getDownloadHealth('venue', 'player');
    assert.deepEqual(result, {
        checkedAt: result.checkedAt,
        current: 5,
        pending: 1,
        state: 'deferred',
        total: 6,
        unverified: 0,
    });
    report.record(['replacement'], { pending: [], verified: ['replacement'] });
    report.publish('complete');
    const updated = getDownloadHealth('venue', 'player');
    assert.equal(updated.state, 'complete');
    assert.equal(updated.current, 6);
    assert.equal(updated.pending, 0);
});

test('re-enabling checks clears disabled status, ordinary restarts do not reset a report', () => {
    const report = downloadReport('one', 'admin');
    assert.equal(getDownloadHealth('one', 'admin'), undefined);
    report.publish('disabled');
    const next = downloadReport('one', 'admin');
    next.enable();
    assert.equal(getDownloadHealth('one', 'admin').state, 'waiting');
    next.publish('complete');
    downloadReport('one', 'admin').enable();
    assert.equal(getDownloadHealth('one', 'admin').state, 'complete');
});

test('startup only flags the same unresolved tracks from a completed scheduled check', () => {
    const storage = new Map();
    const history = {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
    };
    const check = (source, ids, server = 's', account = 'a') => {
        const report = downloadReport(server, account);
        report.start();
        for (const id of ids) report.expect(id);
        report.record(ids, { pending: [], verified: [] });
        report.finish(source, history);
        return getDownloadHealth(server, account);
    };
    const ids = Array.from({ length: 2372 }, (_, i) => 'private-track-' + i);
    assert.equal(check('startup', ids).overnightUnverified, 0);
    assert.equal(storage.size, 0);
    assert.equal(getDownloadIssues('s', 'a'), undefined);
    const interrupted = downloadReport('s', 'a');
    interrupted.expect(ids[0]);
    interrupted.record([ids[0]], { pending: [], verified: [] });
    interrupted.publish('retrying');
    assert.equal(check('startup', ids).overnightUnverified, 0);
    const overnight = check('scheduled', ids);
    assert.equal(overnight.overnightUnverified, 2372);
    let offset = 0;
    while (offset < ids.length) {
        const page = getDownloadIssues('s', 'a', { checkedAt: overnight.checkedAt, offset });
        assert.equal(page.offset, offset);
        assert.ok(page.tracks.length && page.tracks.length <= 25);
        assert.ok(Buffer.byteLength(JSON.stringify(page.tracks)) < 8300);
        offset += page.tracks.length;
    }
    assert.equal(offset, 2372);
    assert.equal(JSON.stringify(overnight).includes('private-track-'), false);
    assert.equal(check('startup', ids).overnightUnverified, 2372);
    assert.equal(check('startup', [ids[0], 'new', 'new']).overnightUnverified, 1);
    assert.equal(check('startup', ids, 'other').overnightUnverified, 0);
    assert.equal(check('startup', ids, 's', 'other').overnightUnverified, 0);
    check('scheduled', []);
    assert.equal(getDownloadIssues('s', 'a'), undefined);
    assert.equal(check('startup', ids).overnightUnverified, 0);
});

test('only confirmed issues send display labels and scheduled reasons, on request for the same report', () => {
    let history;
    const store = {
        getItem: () => history,
        setItem: (_, data) => {
            history = data;
        },
    };
    const ids = ['private-id', 'fixed', 'later', 'missing'];
    const run = (source) => {
        const report = downloadReport('venue', 'user');
        report.start();
        for (const id of ids)
            report.expect(id, { artistName: 'Artist', name: 'Song' }, 'First album');
        report.expect(ids[0], { artistName: 'Artist', name: 'Song' }, 'Duplicate album');
        report.record(ids, {
            pending: ['missing'],
            reasons:
                source === 'scheduled'
                    ? [
                          { id: ids[0], reason: 'duration-mismatch' },
                          { id: 'fixed', reason: 'size-mismatch' },
                      ]
                    : [],
            verified: source === 'startup' ? [] : ['later'],
        });
        report.record(['fixed'], { pending: [], verified: ['fixed'] });
        assert.equal(getDownloadIssues('venue', 'user'), undefined);
        report.finish(source, store);
        const { checkedAt, overnightUnverified } = getDownloadHealth('venue', 'user');
        assert.equal(overnightUnverified, 1);
        const marker = { checkedAt };
        assert.deepEqual(getDownloadIssues('venue', 'user'), marker);
        assert.equal(getDownloadIssues('venue', 'other'), undefined);
        assert.equal(getDownloadIssues('other', 'user'), undefined);
        for (const request of [
            { checkedAt: checkedAt - 1, offset: 0 },
            { checkedAt, offset: -1 },
            { checkedAt, offset: 1 },
            { checkedAt, offset: 0.5 },
        ]) {
            assert.deepEqual(getDownloadIssues('venue', 'user', request), marker);
        }
        return getDownloadIssues('venue', 'user', { checkedAt, offset: 0 }).tracks;
    };
    const issue = {
        album: 'First album',
        artist: 'Artist',
        reason: 'duration-mismatch',
        title: 'Song',
    };
    assert.deepEqual(run('scheduled'), [issue]);
    assert.doesNotMatch(history, /Song|Artist|album/);
    assert.deepEqual(run('startup'), [issue]);
    history = JSON.stringify([ids[0]]);
    assert.deepEqual(run('startup'), [{ ...issue, reason: 'previous-check' }]);
    history = JSON.stringify([[ids[0], 'arbitrary error text']]);
    assert.deepEqual(run('startup'), [{ ...issue, reason: 'previous-check' }]);
});

test('labels never include file paths or URLs and large reports fit the player request', () => {
    const report = downloadReport('s', 'p');
    const ids = Array.from({ length: 80 }, (_, i) => String(i));
    const long = '🎵'.repeat(300);
    for (const id of ids)
        report.expect(
            id,
            { artistName: 'https://example.test/token', name: long },
            'C:\\private\\file.mp3',
        );
    report.record(ids, {
        pending: [],
        reasons: ids.map((id) => ({ id, reason: 'catalogue-unavailable' })),
        verified: [],
    });
    report.finish('scheduled', {
        setItem: () => {
            throw new Error('full');
        },
    });
    const { checkedAt } = getDownloadHealth('s', 'p');
    const page = getDownloadIssues('s', 'p', { checkedAt, offset: 0 });
    assert.ok(page.tracks.length > 0 && page.tracks.length < 25);
    assert.ok(Buffer.byteLength(JSON.stringify(page.tracks)) < 8300);
    assert.deepEqual(page.tracks[0], {
        album: 'Unknown collection',
        artist: 'Unknown artist',
        reason: 'catalogue-unavailable',
        title: '🎵'.repeat(160),
    });
});
