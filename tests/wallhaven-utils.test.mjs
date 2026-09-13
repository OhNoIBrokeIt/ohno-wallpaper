import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createManagedDownloadBasename,
    isImageContentType,
    isManagedDownloadBasename,
    isSuccessfulHttpStatus,
    originalDownloadBasename,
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
    const names = stableDownloadedNames(new Set([
        '1720000000000-wallhaven-legacy.jpg',
        'ohno-wallpaper-1720000000000-123e4567-e89b-42d3-a456-426614174000-wallhaven-ab12cd.jpg',
        '2024-family.jpg',
    ]));
    assert.equal(names.has('wallhaven-ab12cd.jpg'), true);
    assert.equal(names.has('wallhaven-legacy.jpg'), true);
    assert.equal(names.has('family.jpg'), false,
        'ordinary numeric-prefix filenames must not be treated as downloads');
});

test('managed download names carry an explicit deletion marker', () => {
    const name = createManagedDownloadBasename(
        'wallhaven-ab12cd.jpg',
        1720000000000,
        '123e4567-e89b-42d3-a456-426614174000'
    );

    assert.equal(
        name,
        'ohno-wallpaper-1720000000000-123e4567-e89b-42d3-a456-426614174000-wallhaven-ab12cd.jpg'
    );
    assert.equal(isManagedDownloadBasename(name), true);
    assert.equal(originalDownloadBasename(name), 'wallhaven-ab12cd.jpg');

    assert.equal(isManagedDownloadBasename('1720000000000-wallhaven-ab12cd.jpg'), false,
        'legacy timestamp names are recognized for dedupe but are not safe deletion provenance');
    assert.equal(isManagedDownloadBasename('ohno-wallpaper-family.jpg'), false);
    assert.equal(isManagedDownloadBasename('2024-family.jpg'), false);
    assert.equal(originalDownloadBasename('2024-family.jpg'), '2024-family.jpg');
});

test('Fisher-Yates shuffle is deterministic with an injected random source', () => {
    const values = [1, 2, 3, 4];
    assert.deepEqual(shuffledCopy(values, () => 0), [2, 3, 4, 1]);
    assert.deepEqual(values, [1, 2, 3, 4], 'input remains unchanged');
});
