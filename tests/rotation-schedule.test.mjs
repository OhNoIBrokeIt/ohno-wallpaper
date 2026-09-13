import assert from 'node:assert/strict';
import test from 'node:test';

import {planRotation} from '../rotationSchedule.js';

const THIRTY_MINUTES = 30 * 60;

test('re-enable preserves an unexpired wallpaper deadline', () => {
    const firstEnable = planRotation({
        nowSeconds: 1_000,
        intervalSeconds: THIRTY_MINUTES,
        savedDeadline: 0,
    });
    assert.deepEqual(firstEnable, {
        rotateNow: false,
        nextDeadline: 2_800,
        delaySeconds: 1_800,
    });

    const afterUnlock = planRotation({
        nowSeconds: 2_200,
        intervalSeconds: THIRTY_MINUTES,
        savedDeadline: firstEnable.nextDeadline,
    });
    assert.deepEqual(afterUnlock, {
        rotateNow: false,
        nextDeadline: 2_800,
        delaySeconds: 600,
    });
});

test('re-enable rotates once when the saved deadline elapsed while locked', () => {
    assert.deepEqual(planRotation({
        nowSeconds: 3_000,
        intervalSeconds: THIRTY_MINUTES,
        savedDeadline: 2_800,
    }), {
        rotateNow: true,
        nextDeadline: 4_800,
        delaySeconds: 1_800,
    });
});

test('an explicit interval change starts a fresh countdown', () => {
    assert.deepEqual(planRotation({
        nowSeconds: 2_200,
        intervalSeconds: THIRTY_MINUTES,
        savedDeadline: 2_800,
        reset: true,
    }), {
        rotateNow: false,
        nextDeadline: 4_000,
        delaySeconds: 1_800,
    });
});

test('disabled rotation clears its persisted deadline', () => {
    assert.deepEqual(planRotation({
        nowSeconds: 2_200,
        intervalSeconds: 0,
        savedDeadline: 2_800,
    }), {
        rotateNow: false,
        nextDeadline: 0,
        delaySeconds: 0,
    });
});
