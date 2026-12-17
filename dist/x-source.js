import { isOriginalDownload, isXPage, parseMediaUrl } from './media.js';
export const X_SOURCE_PREFIX = 'xSource:';
const DETAIL_PREFIX = 'xSourceDetail:';
const EXPORT_STATE = 'xSourceExportState';
function detailMetadata(raw) {
    return { ...xSourceMetadata(raw), ...(raw?.text === '' ? { text: '' } : {}) };
}
function detailKey(pair) {
    return DETAIL_PREFIX + pair.mediaId + ':' + pair.postId;
}
export async function storeXSourceDetails(records) {
    const rows = Object.fromEntries(records.map(record => [detailKey(record), detailMetadata(record)]));
    if (Object.keys(rows).length)
        await chrome.storage.local.set(rows);
}
export function xSourcePair(mediaId, postId) {
    if (typeof mediaId === 'string' && /^[A-Za-z0-9_-]+$/.test(mediaId) &&
        typeof postId === 'string' && /^\d+$/.test(postId))
        return { mediaId, postId };
}
export function xSourceKey({ mediaId, postId }) {
    return X_SOURCE_PREFIX + mediaId + ':' + postId;
}
export function xSourceMetadata(raw) {
    if (!raw || typeof raw !== 'object')
        return {};
    const { handle, displayName, text } = raw;
    return {
        ...(typeof handle === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(handle) ? { handle } : {}),
        ...(typeof displayName === 'string' && displayName.trim() ? { displayName: displayName.slice(0, 150) } : {}),
        ...(typeof text === 'string' && text.trim() ? { text: text.slice(0, 16000) } : {}),
    };
}
function originalPath(item, mediaId) {
    if (typeof item.filename !== 'string' || !isOriginalDownload(item, mediaId))
        return;
    const path = item.filename.replace(/\\/g, '/');
    if (/^(?:[A-Za-z]:\/|\/)/.test(path) && !path.endsWith('/') && !path.includes('\0'))
        return path;
}
export async function buildXSource(current = []) {
    const [stored, downloads] = await Promise.all([
        chrome.storage.local.get(null),
        chrome.downloads.search({ urlRegex: '^https://pbs\\.twimg\\.com/media/', state: 'complete', limit: 0 }).catch(() => []),
    ]);
    const records = new Map();
    const savedDownloads = new Map();
    const detail = new Map();
    const verified = new Set();
    const put = (mediaId, postId, metadata, confirmed = false, allowEmpty = false) => {
        const pair = xSourcePair(mediaId, postId);
        if (!pair)
            return;
        const key = xSourceKey(pair);
        if (confirmed)
            verified.add(key);
        records.set(key, { ...pair, ...records.get(key), ...(allowEmpty ? detailMetadata(metadata) : xSourceMetadata(metadata)) });
    };
    for (const [key, value] of Object.entries(stored)) {
        if (key.startsWith('savedImage:') && value && typeof value === 'object' && !Array.isArray(value)) {
            const { postId, downloadId } = value;
            const pair = xSourcePair(key.slice('savedImage:'.length), postId);
            if (!pair)
                continue;
            put(pair.mediaId, pair.postId);
            if (typeof downloadId === 'number' && Number.isInteger(downloadId))
                savedDownloads.set(xSourceKey(pair), downloadId);
        }
        else if (key.startsWith('mediaPost:'))
            put(key.slice('mediaPost:'.length), value);
        else if (key.startsWith(X_SOURCE_PREFIX) && value && typeof value === 'object' && !Array.isArray(value)) {
            const parts = key.slice(X_SOURCE_PREFIX.length).split(':');
            const confirmed = value.verified === true;
            if (parts.length === 2)
                put(parts[0], parts[1], confirmed ? value : undefined, confirmed);
        }
        else if (key.startsWith(DETAIL_PREFIX)) {
            const [mediaId, postId, extra] = key.slice(DETAIL_PREFIX.length).split(':');
            const pair = extra === undefined && xSourcePair(mediaId, postId);
            if (pair)
                detail.set(xSourceKey(pair), { ...pair, ...detailMetadata(value) });
        }
    }
    const captured = [];
    for (const record of current) {
        const pair = xSourcePair(record.mediaId, record.postId);
        if (!pair)
            continue;
        const key = xSourceKey(pair);
        const previous = detailMetadata(detail.get(key));
        const metadata = { ...previous, ...detailMetadata(record) };
        if (previous.text && metadata.text === '')
            metadata.text = previous.text;
        detail.set(key, { ...pair, ...metadata });
        captured.push({ ...pair, ...metadata });
    }
    // Detail captures have their own keys so a later save cannot erase them.
    await storeXSourceDetails(captured);
    for (const [key, record] of detail) {
        // Native data can contain the full body when the visible page was shortened.
        put(record.mediaId, record.postId, { ...record, ...records.get(key) }, true, true);
    }
    const paths = new Map();
    const byId = new Map();
    for (const item of downloads) {
        const media = parseMediaUrl(item.url);
        const path = media && originalPath(item, media.mediaId);
        if (!media || !path)
            continue;
        const found = paths.get(media.mediaId) ?? new Set();
        found.add(path);
        paths.set(media.mediaId, found);
        byId.set(item.id, item);
    }
    const postCounts = new Map();
    for (const { mediaId } of records.values())
        postCounts.set(mediaId, (postCounts.get(mediaId) ?? 0) + 1);
    for (const record of records.values()) {
        const key = xSourceKey(record);
        if (!verified.has(key))
            record.unverified = true;
        const downloadId = savedDownloads.get(key);
        const item = downloadId === undefined ? undefined : byId.get(downloadId);
        const candidates = paths.get(record.mediaId);
        const path = (item && originalPath(item, record.mediaId)) ??
            (postCounts.get(record.mediaId) === 1 && candidates?.size === 1 ? candidates.values().next().value : undefined);
        if (path) {
            record.path = path;
            record.mediaName = path.slice(path.lastIndexOf('/') + 1);
        }
    }
    return { version: 1, records: [...records.values()].sort((a, b) => xSourceKey(a).localeCompare(xSourceKey(b))) };
}
function exportSignature(record) {
    const { handle, displayName, text, path, mediaName, unverified } = record;
    return JSON.stringify([handle, displayName, text, path, mediaName, unverified]);
}
async function completedXSourceDownload(id) {
    const deadline = Date.now() + 30000;
    do {
        const [item] = await chrome.downloads.search({ id });
        if (item?.state === 'complete')
            return true;
        if (!item || item.state === 'interrupted')
            return false;
        await new Promise(resolve => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    throw new Error('X照合ファイルのダウンロード完了を確認できません。');
}
// Call under the side panel's shared lock. A pending file only advances the
// exported rows once Chrome confirms that the download finished.
export async function exportXSource(current = []) {
    const output = await buildXSource(current);
    const stored = await chrome.storage.local.get(EXPORT_STATE);
    const state = stored[EXPORT_STATE] ?? { exported: {} };
    const persist = () => chrome.storage.local.set({ [EXPORT_STATE]: state });
    const acknowledge = async (records) => {
        for (const record of records)
            state.exported[xSourceKey(record)] = exportSignature(record);
        delete state.pending;
        await persist();
    };
    if (state.pending?.downloadId !== undefined && await completedXSourceDownload(state.pending.downloadId)) {
        await acknowledge(state.pending.records);
    }
    const rows = new Map((state.pending?.records ?? []).map(record => [xSourceKey(record), record]));
    for (const record of output.records)
        rows.set(xSourceKey(record), record);
    const records = [...rows.values()].filter(record => state.exported[xSourceKey(record)] !== exportSignature(record));
    state.pending = { records };
    await persist();
    const blob = new Blob([JSON.stringify({ version: 1, records }, null, 2) + '\n'], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const time = new Date().toISOString().replace(/[:.]/g, '-');
    try {
        const downloadId = await chrome.downloads.download({
            url, filename: `ImageAutoSelector/x-source-${time}-${crypto.randomUUID()}.json`, conflictAction: 'uniquify', saveAs: false,
        });
        state.pending.downloadId = downloadId;
        await persist();
        if (!await completedXSourceDownload(downloadId))
            throw new Error('X照合ファイルのダウンロードが中断されました。');
        await acknowledge(records);
        return records.length;
    }
    finally {
        URL.revokeObjectURL(url);
    }
}
// Serialized by executeScript. Use only the active detail page's own article
// and photo permalinks. Quotes and cards can share the outer article element.
export function readXSourceDetail(expectedUrl, batch = false) {
    if (location.href !== expectedUrl)
        return;
    const path = location.pathname.match(/^\/([A-Za-z0-9_]{1,15}|i\/web)\/status\/(\d+)\/?$/);
    if (!path)
        return;
    const root = document.querySelector('[data-testid="primaryColumn"]') ?? document.querySelector('main');
    if (batch) {
        if (document.querySelector('input[autocomplete="username"], input[autocomplete="current-password"]'))
            return { issue: 'login' };
        if (document.querySelector('iframe[src*="captcha"], iframe[src*="arkoselabs"], #challenge-form'))
            return { issue: 'challenge' };
        // Read only page-level notices. Quoted posts and replies can contain tombstones.
        const notices = Array.from(document.querySelectorAll('[role="alert"], [data-testid="error-detail"], [data-testid="emptyState"]'))
            .filter(node => !node.closest('article, [data-testid="cellInnerDiv"]'))
            .map(node => node.innerText?.trim().replace(/’/g, "'"));
        if (notices.some(text => /^(?:rate limit exceeded\.?|too many requests\.?|レート制限を超えました。?)$/i.test(text)))
            return { issue: 'rate-limit' };
        if (notices.some(text => /^(?:this (?:post|tweet) (?:was|has been) deleted\.?|この(?:ポスト|ツイート)は削除されました。?)$/i.test(text)))
            return { issue: 'deleted' };
        if (notices.some(text => /(?:unavailable|doesn.t exist|something went wrong|利用できません|表示できません|問題が発生)/i.test(text)))
            return { issue: 'unavailable' };
    }
    if (!root)
        return;
    const postId = path[2];
    const inside = (node, article) => node.closest('article') === article &&
        !article.contains(node.closest(':not(a)[role="link"], [data-testid="quoteTweet"], [data-testid="card.wrapper"]'));
    const linkPath = (link) => {
        const url = new URL(link.href, location.href);
        return url.origin === location.origin ? url.pathname : '';
    };
    const permalink = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)\/?$/;
    const matches = Array.from(root.querySelectorAll('article')).flatMap(article => {
        const links = Array.from(article.querySelectorAll('a[href]'))
            .filter(link => link.querySelector('time') && inside(link, article))
            .map(link => linkPath(link).match(permalink)).filter(match => match !== null);
        return links.length === 1 && links[0][2] === postId ? [{ article, handle: links[0][1] }] : [];
    });
    if (matches.length !== 1)
        return;
    const { article, handle } = matches[0];
    if (path[1] !== 'i' && path[1] !== 'i/web' && path[1].toLowerCase() !== handle.toLowerCase())
        return;
    const photoPermalink = new RegExp('^/' + handle + '/status/' + postId + '/photo/[1-9][0-9]*/?$', 'i');
    const urls = Array.from(article.querySelectorAll('[data-testid="tweetPhoto"] img')).flatMap(image => {
        const link = image.closest('a[href]');
        return link && inside(image, article) && photoPermalink.test(linkPath(link)) ? [image.currentSrc || image.src] : [];
    });
    const texts = Array.from(article.querySelectorAll('[data-testid="tweetText"]')).filter(node => inside(node, article));
    if (batch && (texts.length > 1 || Array.from(article.querySelectorAll('[data-testid="tweet-text-show-more"]')).some(node => inside(node, article)))) {
        return { issue: 'ambiguous' };
    }
    const names = Array.from(article.querySelectorAll('[data-testid="User-Name"] a[href]'))
        .filter(link => inside(link, article) && linkPath(link).toLowerCase() === '/' + handle.toLowerCase())
        .map(link => link.textContent?.trim()).filter(value => value && !value.startsWith('@'));
    return { postId, urls, metadata: {
            handle,
            ...(names.length === 1 ? { displayName: names[0] } : {}),
            ...(texts.length === 1 ? { text: texts[0].innerText } : batch && urls.length ? { text: '' } : {}),
        } };
}
export async function captureXSourceDetail(tab) {
    if (tab?.id === undefined || !tab.url || !isXPage(tab.url) ||
        !/^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/\d+\/?$/.test(new URL(tab.url).pathname))
        return [];
    const [injection] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: readXSourceDetail, args: [tab.url],
    });
    const detail = injection?.result;
    if (!detail || 'issue' in detail)
        return [];
    return detail.urls.flatMap(url => {
        const pair = xSourcePair(parseMediaUrl(url)?.mediaId, detail.postId);
        return pair ? [{ ...pair, ...xSourceMetadata(detail.metadata) }] : [];
    });
}
