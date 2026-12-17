import { isXPage, parseMediaUrl } from './media.js';
import { buildXSource, readXSourceDetail, storeXSourceDetails } from './x-source.js';
const LIMIT = 5;
const GAP_MS = 5000;
const WAIT_MS = 12000;
const NEXT_NAVIGATION = 'xSourceNextNavigation';
const POST_PROGRESS = 'xSourceBatch:';
const OWNED_TAB = 'xSourceBatchTab';
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const validXSourcePostId = (id) => /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 18446744073709551615n;
let batchRunning = false;
async function closeXSourceTab(tabId) {
    try {
        await chrome.tabs.remove(tabId);
    }
    catch (error) {
        if (await chrome.tabs.get(tabId).catch(() => undefined))
            throw error;
    }
    await chrome.storage.session.remove(OWNED_TAB);
}
async function visitXSourcePost(postId, mediaIds) {
    if (!validXSourcePostId(postId))
        return { issue: 'ambiguous' };
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    if (tab.id === undefined)
        return { issue: 'tab-error' };
    const tabId = tab.id;
    let rateLimited = false;
    const observe = (response) => {
        if (response.tabId === tabId && response.statusCode === 429)
            rateLimited = true;
        return undefined;
    };
    let result = { issue: 'tab-error' };
    const inspect = async () => {
        const deadline = Date.now() + WAIT_MS;
        let inconclusive = false;
        let blankUrl;
        await chrome.tabs.update(tabId, { url: `https://x.com/i/web/status/${postId}` });
        do {
            if (rateLimited)
                return { issue: 'rate-limit' };
            const current = await chrome.tabs.get(tabId);
            const url = current.url;
            if (url && isXPage(url)) {
                const path = new URL(url).pathname;
                if (/^\/(?:login|i\/flow\/login)(?:\/|$)/i.test(path))
                    return { issue: 'login' };
                if (/^\/(?:account\/access|i\/flow\/(?:challenge|verify|consent|signup)|challenge)(?:\/|$)/i.test(path))
                    return { issue: 'challenge' };
                if (current.status === 'complete') {
                    const match = path.match(/^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/(\d+)\/?$/);
                    if (match?.[1] !== postId)
                        return { issue: 'ambiguous' };
                    const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: readXSourceDetail, args: [url, true] });
                    if (rateLimited)
                        return { issue: 'rate-limit' };
                    const detail = injection?.result;
                    if (detail && 'issue' in detail)
                        return detail;
                    if (detail) {
                        const found = new Set(detail.urls.map(raw => parseMediaUrl(raw)?.mediaId));
                        if (detail.postId === postId && mediaIds.every(mediaId => found.has(mediaId)) && typeof detail.metadata.text === 'string') {
                            const metadata = { ...detail.metadata, text: detail.metadata.text.trim() ? detail.metadata.text : '' };
                            if (metadata.text || blankUrl === url)
                                return { records: mediaIds.map(mediaId => ({ mediaId, postId, ...metadata })) };
                            blankUrl = url;
                            await wait(1000);
                            continue;
                        }
                        inconclusive = true;
                    }
                }
            }
            else if (url && url !== 'about:blank' && current.status === 'complete')
                return { issue: 'ambiguous' };
            blankUrl = undefined;
            await wait(500);
        } while (Date.now() < deadline);
        return { issue: rateLimited ? 'rate-limit' : inconclusive ? 'ambiguous' : 'timeout' };
    };
    try {
        await chrome.storage.session.set({ [OWNED_TAB]: tabId });
        chrome.webRequest.onHeadersReceived.addListener(observe, { urls: ['https://x.com/*', 'https://twitter.com/*'], tabId });
        result = await inspect();
    }
    finally {
        try {
            await closeXSourceTab(tabId);
        }
        finally {
            chrome.webRequest.onHeadersReceived.removeListener(observe);
        }
    }
    return rateLimited ? { issue: 'rate-limit' } : result;
}
export async function captureXSourceBatch() {
    if (batchRunning)
        throw new Error('別の画面でX投稿の本文を取得中です。');
    batchRunning = true;
    try {
        const leftoverTab = (await chrome.storage.session.get(OWNED_TAB))[OWNED_TAB];
        if (typeof leftoverTab === 'number')
            await closeXSourceTab(leftoverTab);
        const stored = await chrome.storage.local.get(null);
        const { records } = await buildXSource();
        const recordedPosts = new Set(records.filter(record => record.text !== undefined).map(record => record.postId));
        const candidates = new Map();
        for (const { mediaId, postId } of records) {
            if (recordedPosts.has(postId) || !validXSourcePostId(postId) || stored[POST_PROGRESS + postId] === 'deleted')
                continue;
            const ids = candidates.get(postId) ?? [];
            ids.push(mediaId);
            candidates.set(postId, ids);
        }
        const result = { attempted: 0, captured: 0, unavailable: 0, remaining: candidates.size };
        const previousNavigation = stored[NEXT_NAVIGATION];
        let next = typeof previousNavigation === 'number' ? previousNavigation : 0;
        for (const [postId, mediaIds] of [...candidates].sort(([a], [b]) => a.length - b.length || a.localeCompare(b)).slice(0, LIMIT)) {
            const progress = POST_PROGRESS + postId;
            const gap = Math.min(GAP_MS, next - Date.now());
            if (gap > 0)
                await wait(gap);
            result.attempted++;
            const visit = await visitXSourcePost(postId, mediaIds).catch(() => ({ issue: 'tab-error' }));
            next = Date.now() + GAP_MS;
            try {
                if ('records' in visit) {
                    await storeXSourceDetails(visit.records);
                    result.captured++;
                    result.remaining--;
                }
                else if (visit.issue === 'deleted') {
                    await chrome.storage.local.set({ [progress]: 'deleted' });
                    result.unavailable++;
                    result.remaining--;
                }
                else {
                    result.reason = visit.issue;
                    result.postId = postId;
                    const uncertain = visit.issue === 'ambiguous' || visit.issue === 'timeout' || visit.issue === 'unavailable';
                    result.repeated = uncertain && stored[progress] === 'uncertain';
                    if (uncertain)
                        await chrome.storage.local.set({ [progress]: 'uncertain' });
                }
                await chrome.storage.local.set({ [NEXT_NAVIGATION]: next });
            }
            catch {
                result.reason ?? (result.reason = 'storage-error');
                result.postId = postId;
            }
            if (result.reason)
                break;
        }
        return result;
    }
    finally {
        batchRunning = false;
    }
}
