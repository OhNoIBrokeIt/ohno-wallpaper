export function planRotation({
    nowSeconds,
    intervalSeconds,
    savedDeadline,
    reset = false,
}) {
    const now = Math.trunc(nowSeconds);
    const interval = Math.trunc(intervalSeconds);
    const saved = Math.trunc(savedDeadline);

    if (![now, interval, saved].every(Number.isFinite))
        throw new TypeError('Rotation schedule values must be finite numbers');

    if (interval <= 0) {
        return {
            rotateNow: false,
            nextDeadline: 0,
            delaySeconds: 0,
        };
    }

    const freshDeadline = now + interval;
    // A deadline farther away than one complete interval means the wall clock
    // moved backward. Start a fresh countdown instead of waiting too long.
    if (reset || saved <= 0 || saved > freshDeadline) {
        return {
            rotateNow: false,
            nextDeadline: freshDeadline,
            delaySeconds: interval,
        };
    }

    if (saved <= now) {
        return {
            rotateNow: true,
            nextDeadline: freshDeadline,
            delaySeconds: interval,
        };
    }

    return {
        rotateNow: false,
        nextDeadline: saved,
        delaySeconds: saved - now,
    };
}
