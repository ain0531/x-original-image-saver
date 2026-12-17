export const graphqlUrls = ['https://x.com/i/api/graphql/*', 'https://api.x.com/graphql/*', 'https://api.x.com/i/api/graphql/*'];
export function graphqlOperation(raw) {
    try {
        const url = new URL(raw);
        if (url.username || url.password || url.hash)
            return;
        if (url.origin === 'https://x.com')
            return /^\/i\/api\/graphql\/[\w-]+\/(\w+)$/.exec(url.pathname)?.[1];
        if (url.origin === 'https://api.x.com')
            return /^\/(?:i\/api\/)?graphql\/[\w-]+\/(\w+)$/.exec(url.pathname)?.[1];
    }
    catch {
        return;
    }
}
export function isLoginUrl(raw) {
    try {
        const url = new URL(raw);
        return url.origin === 'https://x.com' && /^\/(?:login|i\/flow\/login|i\/jf\/onboarding)(?:\/|$)/.test(url.pathname);
    }
    catch {
        return false;
    }
}
export function isClientAsset(raw) {
    try {
        const url = new URL(raw);
        return url.origin === 'https://abs.twimg.com' && !url.username && !url.password && !url.search && !url.hash
            && /^\/(?:responsive-web|x-web)\/[\w./~-]+\.js$/.test(url.pathname);
    }
    catch {
        return false;
    }
}
export function clientAssets(html) {
    return Array.from(html.matchAll(/https:\/\/abs\.twimg\.com\/(?:responsive-web|x-web)\/[\w./~-]+\.js(?=["'\s<])/g), match => match[0]);
}
async function scriptText(response) {
    const limit = 5 * 1024 * 1024;
    if (!response.ok || Number(response.headers?.get('content-length')) > limit)
        throw new Error('Xの公開スクリプトを読み込めません。');
    if (!response.body) {
        const text = await response.text();
        if (new TextEncoder().encode(text).length > limit)
            throw new Error('Xの公開スクリプトがサイズ上限を超えました。');
        return text;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0, text = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                return text + decoder.decode();
            bytes += value.byteLength;
            if (bytes > limit)
                throw new Error('Xの公開スクリプトがサイズ上限を超えました。');
            text += decoder.decode(value, { stream: true });
        }
    }
    finally {
        void reader.cancel().catch(() => { });
    }
}
export async function* clientScripts(assets, limit = 40) {
    const queue = [...new Set(assets.filter(isClientAsset))];
    queue.sort((a, b) => Number(!a.includes('/main.')) - Number(!b.includes('/main.')));
    queue.splice(limit);
    const seen = new Set(queue);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        for (let offset = 0; offset < queue.length && !controller.signal.aborted;) {
            const pending = queue.slice(offset, offset + 4);
            offset += pending.length;
            const batch = await Promise.allSettled(pending.map(async (asset) => {
                const js = await scriptText(await fetch(asset, { credentials: 'omit', redirect: 'error', signal: controller.signal }));
                return { asset, js };
            }));
            for (const item of batch) {
                if (item.status !== 'fulfilled' || !item.value.asset.includes('/x-web/'))
                    continue;
                for (const [, href] of item.value.js.matchAll(/["']((?:\.\.?\/|assets\/)[\w./~-]+\.js)["']/g)) {
                    if (queue.length >= limit)
                        break;
                    const url = new URL(href, item.value.asset);
                    if (!url.pathname.startsWith('/x-web/') || !isClientAsset(url.href) || seen.has(url.href))
                        continue;
                    seen.add(url.href);
                    queue.push(url.href);
                }
            }
            yield batch.map(item => item.status === 'fulfilled' ? { status: 'fulfilled', value: item.value.js } : item);
        }
    }
    finally {
        clearTimeout(timer);
        controller.abort();
    }
}
export function graphqlPayload(text) {
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    }
    catch {
        return;
    }
}
export function requestPayload(body) {
    const data = body?.raw;
    if (!data?.length || data.some(chunk => !chunk.bytes))
        return;
    const size = data.reduce((total, chunk) => total + chunk.bytes.byteLength, 0);
    if (size > 65536)
        return;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of data) {
        const buffer = new Uint8Array(chunk.bytes);
        bytes.set(buffer, offset);
        offset += buffer.length;
    }
    return graphqlPayload(new TextDecoder().decode(bytes));
}
export function observeGraphqlRequests(captureBody, observe) {
    const bodies = new Map();
    chrome.webRequest.onBeforeRequest.addListener(details => {
        if (details.tabId < 0 || details.method !== 'POST' || !captureBody(details.url))
            return;
        const payload = requestPayload(details.requestBody);
        if (!payload)
            return;
        if (bodies.size >= 64)
            bodies.delete(bodies.keys().next().value);
        bodies.set(details.requestId, { url: details.url, tabId: details.tabId, payload });
    }, { urls: graphqlUrls }, ['requestBody']);
    chrome.webRequest.onBeforeSendHeaders.addListener(details => {
        if (details.tabId < 0 || !['GET', 'POST'].includes(details.method) || !graphqlOperation(details.url))
            return;
        const body = bodies.get(details.requestId);
        bodies.delete(details.requestId);
        const payload = body?.url === details.url && body.tabId === details.tabId ? body.payload : undefined;
        observe(details, payload);
    }, { urls: graphqlUrls }, ['requestHeaders']);
}
