import test from 'node:test';
import assert from 'node:assert/strict';
import {monitorsFromState, fitDisplays} from '../displayLayout.js';
const mode = (w, h) => ['current', w, h, 60, 1, [1, 1.25], {'is-current': true}];
const physical = [[['DP-1', 'MSI', 'Ultrawide', ''], [mode(5120, 1440)], {}], [['DP-2', 'IOC', '4K', ''], [mode(3840, 2160)], {}]];
const logical = [[0, 1728, 1, 0, true, [['DP-1']], {}], [453, 0, 1.25, 0, false, [['DP-2']], {}]];
test('Mutter fractional scaling preserves the upper display offset and shared edge', () => {
    const monitors = monitorsFromState([1, physical, logical, {'layout-mode': 1}]);
    assert.deepEqual(monitors[1].geometry, {x: 453, y: 0, width: 3072, height: 1728});
    assert.equal(monitors[0].primary, true);
    const [lower, upper] = fitDisplays(monitors);
    assert.ok(Math.abs(upper.rect.y + upper.rect.height - lower.rect.y) < 0.01);
    assert.ok(Math.abs(upper.rect.width / lower.rect.width - 3072 / 5120) < 0.001);
    assert.ok(upper.rect.x > lower.rect.x);
});
test('portrait and physical layout modes preserve their coordinate units', () => {
    const rotated = [[-2160, 0, 1.25, 1, false, [['DP-2']], {}]];
    const [monitor] = monitorsFromState([1, physical, rotated, {'layout-mode': 2}]);
    assert.deepEqual(monitor.geometry, {x: -2160, y: 0, width: 2160, height: 3840});
    const [fit] = fitDisplays([monitor]);
    assert.ok(fit.rect.x >= 0 && fit.rect.y >= 0);
    assert.deepEqual(fitDisplays([]), []);
});
