import assert from 'node:assert/strict';
import test from 'node:test';

import {
    isImageContentType,
    isSuccessfulHttpStatus,
    safeDownloadBasename,
    shuffledCopy,
    stableDownloadedNames,
} from '../wallhavenUtils.js';

test('HTTP validation accepts only successful image responses', () => {
    assert.equal(isSuccessfulHttpStatus(200), true);
    assert.equal(isSuccessfulHttpStatus(299), true);
    assert.equal(isSuccessfulHttpStatus(302), false);
    assert.equal(isSuccessfulHttpStatus(404), false);
    assert.equal(isImageContentType('image/jpeg'), true);
    assert.equal(isImageContentType('IMAGE/PNG; charset=binary'), true);
    assert.equal(isImageContentType('text/html'), false);
});

test('download basenames cannot escape the destination directory', () => {
    assert.equal(
        safeDownloadBasename('https://w.wallhaven.cc/full/ab/wallhaven-ab12cd.jpg?token=x'),
        'wallhaven-ab12cd.jpg'
    );
    assert.equal(safeDownloadBasename('https://example.test/%2E%2E%2Fevil.png'), '___evil.png');
});

test('timestamped downloads compare by stable source basename', () => {
    const names = stableDownloadedNames(new Set(['1720000000-wallhaven-ab12cd.jpg']));
    assert.equal(names.has('wallhaven-ab12cd.jpg'), true);
});

test('Fisher-Yates shuffle is deterministic with an injected random source', () => {
    const values = [1, 2, 3, 4];
    assert.deepEqual(shuffledCopy(values, () => 0), [2, 3, 4, 1]);
    assert.deepEqual(values, [1, 2, 3, 4], 'input remains unchanged');
});
