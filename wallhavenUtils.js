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
        stable.add(name.replace(/^\d+-/, ''));
    }
    return stable;
}
