import assert from 'node:assert/strict';
import test from 'node:test';

import {
    downloadReport,
    getDownloadHealth,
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
