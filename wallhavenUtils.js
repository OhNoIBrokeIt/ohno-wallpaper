const MANAGED_DOWNLOAD_PREFIX = 'ohno-wallpaper-';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGED_DOWNLOAD_PATTERN = /^ohno-wallpaper-\d{13,}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-([A-Za-z0-9._-]+)$/i;
const LEGACY_WALLHAVEN_PATTERN = /^\d{13,}-(wallhaven-[A-Za-z0-9]+\.(?:jpe?g|png|webp))$/i;

export function isSuccessfulHttpStatus(status) {
    return Number.isInteger(status) && status >= 200 && status < 300;
}

export function isImageContentType(contentType) {
    return typeof contentType === 'string' &&
        contentType.toLowerCase().startsWith('image/');
}

export function safeDownloadBasename(url, fallback = 'wallpaper.jpg') {
    const withoutQuery = String(url).split(/[?#]/, 1)[0];
    const encoded = withoutQuery.split('/').pop() || fallback;
    let decoded = encoded;
    try {
        decoded = decodeURIComponent(encoded);
    } catch (_error) {
        // Keep the encoded basename when the URL contains malformed escapes.
    }

    const safe = decoded
        .replace(/[^A-Za-z0-9._-]/g, '_')
        .replace(/^\.+/, dots => '_'.repeat(dots.length));
    return safe && safe !== '.' && safe !== '..' ? safe : fallback;
}

// New downloads live in a reserved filename namespace and carry a random
// nonce. Deletion requires this exact marker, preventing ordinary images in a
// configured Wallhaven directory from being mistaken for managed downloads.
export function createManagedDownloadBasename(sourceBasename, timestamp, nonce) {
    if (!Number.isSafeInteger(timestamp) || timestamp < 1_000_000_000_000)
        throw new TypeError('managed download timestamp must be a millisecond Unix timestamp');

    if (typeof nonce !== 'string' || !UUID_PATTERN.test(nonce))
        throw new TypeError('managed download nonce must be a UUID');

    const safeSource = safeDownloadBasename(sourceBasename);
    return `${MANAGED_DOWNLOAD_PREFIX}${timestamp}-${nonce}-${safeSource}`;
}

export function isManagedDownloadBasename(name) {
    return typeof name === 'string' && MANAGED_DOWNLOAD_PATTERN.test(name);
}

// Legacy timestamp-only Wallhaven names remain recognizable for download
// deduplication, but only the stronger managed namespace above is accepted as
// deletion provenance.
export function originalDownloadBasename(name) {
    if (typeof name !== 'string')
        return name;

    return name.match(MANAGED_DOWNLOAD_PATTERN)?.[1] ??
        name.match(LEGACY_WALLHAVEN_PATTERN)?.[1] ??
        name;
}

export function shuffledCopy(items, random = Math.random) {
    const shuffled = [...items];
    for (let index = shuffled.length - 1; index > 0; index--) {
        const swapIndex = Math.floor(random() * (index + 1));
        [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
    }
    return shuffled;
}

export function stableDownloadedNames(names) {
    const stable = new Set();
    for (const name of names) {
        stable.add(name);
        stable.add(originalDownloadBasename(name));
    }
    return stable;
}
