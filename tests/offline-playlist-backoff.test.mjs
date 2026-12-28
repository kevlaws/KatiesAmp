import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createOfflinePlaylistBackoff,
    getPlaylistLookupStatus,
} from '../src/renderer/features/offline/utils/offline-playlist-backoff.ts';

const hour = 60 * 60 * 1000;

test('an unavailable playlist waits one hour, then six hours until its ID recovers', () => {
    let time = 0;
    const backoff = createOfflinePlaylistBackoff(() => time);

    assert.equal(backoff.isDeferred('old'), false);
    for (const hours of [1, 6, 6]) {
        assert.equal(backoff.defer('old', 404), hours);
        time += hours * hour - 1;
        assert.equal(backoff.isDeferred('old'), true);
        assert.equal(backoff.isDeferred('other'), false);
        time += 1;
        assert.equal(backoff.isDeferred('old'), false);
    }

    backoff.clear('old');
    assert.equal(backoff.defer('old', 410), 1);
    backoff.clear('old');
    assert.equal(backoff.isDeferred('old'), false);
});

test('denied access is isolated to one playlist within one signed-in session', () => {
    const backoff = createOfflinePlaylistBackoff();
    backoff.defer('old', 403);
    backoff.clear('same-name-different-id');
    assert.equal(backoff.isDeferred('old'), true);
    assert.equal(createOfflinePlaylistBackoff().isDeferred('old'), false);
});

test('temporary errors and authentication failures keep the normal retry schedule', () => {
    const backoff = createOfflinePlaylistBackoff();
    for (const status of [undefined, 400, 401, 408, 429, 500, 503]) {
        assert.equal(backoff.defer('playlist', status), undefined);
        assert.equal(backoff.isDeferred('playlist'), false);
    }
});

test('only a numeric playlist lookup status is used for retry decisions', () => {
    const error = Object.assign(new Error('membership lookup failed'), { httpStatus: 404 });
    assert.equal(getPlaylistLookupStatus(error), 404);
    assert.equal(getPlaylistLookupStatus(new Error('Download failed with HTTP 404')), undefined);
    assert.equal(getPlaylistLookupStatus({ response: { status: 404 } }), undefined);
    assert.equal(getPlaylistLookupStatus(null), undefined);
});
