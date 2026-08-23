import assert from 'node:assert/strict';
import test from 'node:test';

import {LatestWinsRunner, SingleFlightMap} from '../asyncCoordinator.js';

function deferred() {
    let resolve;
    const promise = new Promise(done => {
        resolve = done;
    });
    return {promise, resolve};
}

test('SingleFlightMap shares one operation per key and retires it', async () => {
    const flights = new SingleFlightMap();
    const gate = deferred();
    let calls = 0;
    const factory = async () => {
        calls++;
        await gate.promise;
        return ['wallpaper.jpg'];
    };

    const first = flights.run('/pictures', factory);
    const second = flights.run('/pictures', factory);
    assert.equal(first, second);
    assert.equal(calls, 0, 'factory begins on the next microtask');

    await Promise.resolve();
    assert.equal(calls, 1);
    assert.equal(flights.size, 1);
    gate.resolve();
    assert.deepEqual(await first, ['wallpaper.jpg']);
    assert.equal(flights.size, 0);
});

test('LatestWinsRunner serializes work and invalidates an old commit', async () => {
    const firstGate = deferred();
    const seen = [];
    let active = 0;
    let maximumActive = 0;
    const runner = new LatestWinsRunner(async (value, context) => {
        active++;
        maximumActive = Math.max(maximumActive, active);
        if (value === 'first')
            await firstGate.promise;
        seen.push({value, current: context.isCurrent()});
        active--;
    });

    const idle = runner.request('first');
    await Promise.resolve();
    runner.request('second');
    firstGate.resolve();
    await idle;

    assert.equal(maximumActive, 1);
    assert.deepEqual(seen, [
        {value: 'first', current: false},
        {value: 'second', current: true},
    ]);
});

test('LatestWinsRunner merges a burst into one trailing task', async () => {
    const gate = deferred();
    const seen = [];
    const runner = new LatestWinsRunner(async (value, context) => {
        if (value.values[0] === 0)
            await gate.promise;
        if (context.isCurrent())
            seen.push(value.values);
    }, {
        merge: (previous, next) => ({values: [...previous.values, ...next.values]}),
    });

    const idle = runner.request({values: [0]});
    await Promise.resolve();
    for (let value = 1; value <= 20; value++)
        runner.request({values: [value]});
    gate.resolve();
    await idle;

    assert.deepEqual(seen, [Array.from({length: 20}, (_unused, index) => index + 1)]);
});

test('cancel discards pending work and invalidates the running task', async () => {
    const gate = deferred();
    const commits = [];
    const runner = new LatestWinsRunner(async (value, context) => {
        await gate.promise;
        if (context.isCurrent())
            commits.push(value);
    });

    const idle = runner.request('running');
    await Promise.resolve();
    runner.request('pending');
    runner.cancel();
    gate.resolve();
    await idle;

    assert.deepEqual(commits, []);
});
