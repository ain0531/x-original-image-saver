import { parseBookmarkPage } from './bookmarks.js';
import { network, assertBookmarkScope } from './sources.js';
import { clientAssets, clientScripts, graphqlOperation, graphqlPayload, isLoginUrl, observeGraphqlRequests } from './x-client.js';
const DIRECT_KEY = 'bookmarkDirect:';
const ORIGIN = 'https://x.com';
const BOOTSTRAP_TAB_KEY = 'bookmarkBootstrapTab';
const BOOTSTRAP_READY_KEY = 'bookmarkBootstrapReady:';
const validRoute = (raw) => {
    const operation = graphqlOperation(raw);
    return operation === 'Bookmarks' || operation === 'BookmarkTimeline' && new URL(raw).origin === 'https://api.x.com';
};
export function featureValues(text) {
    const values = {};
    // Parse literal values only; do not evaluate downloaded JavaScript.
    const boolean = (raw) => raw === 'true' || raw === '!0';
    for (const match of text.matchAll(/["']?([a-zA-Z0-9_]+)["']?\s*:\s*\{\s*["']?value["']?\s*:\s*(true|false|!0|!1)\s*(?=[,}])/g))
        values[match[1]] = boolean(match[2]);
    for (const match of text.matchAll(/["']?([a-zA-Z0-9_]+)["']?\s*:\s*(true|false|!0|!1)\s*(?=[,}])/g))
        if (!(match[1] in values))
            values[match[1]] = boolean(match[2]);
    return values;
}
export function clientBookmarkConfig(text, values, operation = 'Bookmarks') {
    const queryId = '["\']?queryId["\']?\\s*:\\s*["\']([A-Za-z0-9_-]+)["\']';
    const name = '["\']?operationName["\']?\\s*:\\s*["\']' + operation + '["\']';
    const match = new RegExp(queryId + '\\s*,\\s*' + name + '|' + name + '\\s*,\\s*' + queryId).exec(text);
    if (!match)
        return;
    const section = text.slice(match.index, match.index + 6000);
    const list = /["']?featureSwitches["']?\s*:\s*\[([^\]]*)\]/.exec(section)?.[1];
    if (list === undefined)
        return;
    const features = {};
    for (const name of list.matchAll(/["']([a-zA-Z0-9_]+)["']/g)) {
        const key = name[1];
        // Narrow compatibility setting, not a blanket false for unknown features.
        // Native captured requests also use false for this reply-downvote flag:
        // https://github.com/fa0311/twitter_api_safe_relay_skills/blob/main/skills/twitter-api-relay/requests.ndjson
        const value = typeof values[key] === 'boolean' ? values[key] : operation !== 'Bookmarks' && key === 'rweb_conversational_replies_downvote_enabled' ? false : undefined;
        if (typeof value !== 'boolean')
            throw new Error(`Xの${operation === 'Bookmarks' ? 'ブックマーク' : 'アカウントメディア'}取得設定を確認できません（不足: ${key}）。`);
        features[key] = value;
    }
    const token = /["'](AAAAAAA[A-Za-z0-9%_-]{30,})["']/.exec(text)?.[1];
    return { route: `${ORIGIN}/i/api/graphql/${match[1] ?? match[2]}/${operation}`, authorization: token ? `Bearer ${token}` : undefined, features };
}
export class DirectBookmarks {
    constructor() {
        this.captures = Promise.resolve();
        this.initialPages = new Map();
        this.recovery = this.cleanupBootstrap().catch(() => { });
        observeGraphqlRequests(validRoute, (details, payload) => {
            if (details.method === 'POST' && !payload)
                return;
            this.captures = this.captures.then(() => this.capture(details, payload)).catch(() => { });
        });
    }
    async cookieStore(tabId) {
        const stores = await chrome.cookies.getAllCookieStores();
        const store = stores.find(store => store.tabIds.includes(tabId));
        if (!store)
            throw new Error('Xのログイン状態を確認するブラウザーの領域を特定できません。');
        return store.id;
    }
    async identity(storeId, origin = ORIGIN) {
        const cookies = await chrome.cookies.getAll({ url: origin + '/', storeId });
        const auth = cookies.find(cookie => cookie.name === 'auth_token')?.value;
        const csrf = cookies.find(cookie => cookie.name === 'ct0')?.value;
        if (!auth || !csrf)
            throw new Error('Xにログインしてから再試行してください。');
        // Cookies are read every time; only the hash of an unchanged token is reused.
        if (this.fingerprint?.auth !== auth) {
            const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(auth));
            this.fingerprint = { auth, value: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') };
        }
        return { storeId, csrf, scope: JSON.stringify([ORIGIN + '/i/bookmarks', 'Bookmarks', storeId + ':' + this.fingerprint.value]) };
    }
    async login(tabId) {
        const storeId = await this.cookieStore(tabId);
        const expected = chrome.extension.inIncognitoContext ? '1' : '0';
        if (storeId !== expected)
            throw new Error('このブラウザー領域では直接取得を実行できません。通常のウィンドウで実行してください。');
        return this.identity(storeId);
    }
    async sessionIdentity(storeId) { return this.identity(storeId); }
    async routeIdentity(identity, route) {
        const origin = new URL(route).origin;
        if (origin === ORIGIN)
            return identity;
        if (origin !== 'https://api.x.com')
            throw new Error('X以外の取得先は使用できません。');
        const endpoint = await this.identity(identity.storeId, origin);
        if (endpoint.scope !== identity.scope)
            throw new Error('XのAPIとページのログイン・アカウントが一致しません。');
        return endpoint;
    }
    async clientSession(storeId, scope) {
        await this.captures;
        await this.check(storeId, scope);
        const saved = (await chrome.storage.session.get(DIRECT_KEY + storeId))[DIRECT_KEY + storeId];
        return saved?.scope === scope ? { authorization: saved.authorization, features: saved.features ?? {} } : { features: {} };
    }
    async capture(details, payload) {
        const headers = new Map((details.requestHeaders ?? []).map(header => [header.name.toLowerCase(), header.value ?? '']));
        const authorization = headers.get('authorization');
        if (!authorization?.startsWith('Bearer ') || headers.has('x-guest-token') || headers.has('x-act-as-user-id'))
            return;
        const storeId = await this.cookieStore(details.tabId);
        const identity = await this.identity(storeId);
        if (headers.get('x-csrf-token') !== (await this.routeIdentity(identity, details.url)).csrf)
            return;
        const key = DIRECT_KEY + storeId;
        const old = (await chrome.storage.session.get(key))[key];
        const url = new URL(details.url);
        const rawFeatures = payload?.features ?? graphqlPayload(url.searchParams.get('features') ?? '{}');
        const features = Object.fromEntries(Object.entries(rawFeatures ?? {}).filter((entry) => typeof entry[1] === 'boolean'));
        const variables = payload?.variables ?? graphqlPayload(url.searchParams.get('variables') ?? '{}');
        const bookmark = validRoute(details.url) && !!variables && typeof variables === 'object' && !Array.isArray(variables);
        const clientHeaders = Object.fromEntries(['x-twitter-auth-type', 'x-twitter-active-user', 'x-twitter-client-language'].flatMap(name => {
            const value = headers.get(name);
            return value ? [[name, value]] : [];
        }));
        const same = old?.scope === identity.scope;
        const next = {
            scope: identity.scope, authorization: !bookmark && same && old.route ? old.authorization : authorization, at: Date.now(),
            route: bookmark ? details.url : same ? old?.route : undefined,
            method: bookmark ? (payload ? 'POST' : 'GET') : same ? old?.method : undefined,
            payload: bookmark ? payload && { variables, features: payload.features, fieldToggles: payload.fieldToggles, queryId: payload.queryId } : same ? old?.payload : undefined,
            bookmarkFeatures: bookmark ? features : same ? old?.bookmarkFeatures : undefined,
            clientHeaders: bookmark ? clientHeaders : same ? old?.clientHeaders : undefined,
            tabId: bookmark ? details.tabId : same ? old?.tabId : undefined,
            features: { ...(same ? old?.features : {}), ...features },
        };
        // X sends many GraphQL requests; skip unchanged writes, but keep the 1-hour freshness alive.
        if (old && same && old.authorization === next.authorization && old.route === next.route && old.method === next.method && old.tabId === next.tabId && JSON.stringify(old.payload) === JSON.stringify(next.payload) && JSON.stringify(old.bookmarkFeatures) === JSON.stringify(next.bookmarkFeatures) && JSON.stringify(old.clientHeaders) === JSON.stringify(next.clientHeaders) && Date.now() - old.at < 300000 &&
            Object.keys(next.features).length === Object.keys(old.features ?? {}).length && Object.entries(next.features).every(([name, value]) => old.features?.[name] === value))
            return;
        await chrome.storage.session.set({ [key]: next });
    }
    async request(url, init = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
            const response = await fetch(url, { ...init, signal: controller.signal });
            if (!response.ok) {
                const seconds = response.status === 429 ? response.headers?.get('x-rate-limit-reset') : null;
                const reset = seconds && /^\d{1,10}$/.test(seconds) ? Number(seconds) * 1000 : 0;
                const retryAt = response.status === 429 ? (reset > Date.now() ? reset : Date.now() + 15 * 60000) : undefined;
                const retry = retryAt ? ` 再開できる目安: ${new Date(retryAt).toLocaleString('ja-JP')}。` : '';
                throw Object.assign(new Error(`ブックマークのデータ取得に失敗しました（HTTP ${response.status}）。${retry}`), { status: response.status, retryAt });
            }
            return response;
        }
        catch (error) {
            if (controller.signal.aborted)
                throw new Error('ブックマークの通信が時間切れになりました。取得位置は保持します。');
            throw error;
        }
        finally {
            clearTimeout(timer);
        }
    }
    async template(identity) {
        await this.captures;
        const key = DIRECT_KEY + identity.storeId;
        const saved = (await chrome.storage.session.get(key))[key];
        const old = saved?.scope === identity.scope ? saved : undefined;
        if (old?.route && validRoute(old.route) && old.authorization && Date.now() - old.at < 3600000)
            return old;
        // Try text-only discovery before resorting to a temporary native X page.
        const response = await this.request(ORIGIN + '/i/bookmarks', { credentials: 'include' });
        if (isLoginUrl(response.url))
            throw new Error('Xにログインしてから再試行してください。');
        const html = await response.text();
        const values = { ...old?.features, ...featureValues(html) };
        const assets = clientAssets(html);
        let authorization = old?.authorization;
        const pending = [];
        for await (const batch of clientScripts(assets, assets.some(url => url.includes('/x-web/')) ? 40 : 6)) {
            const scripts = batch.flatMap(script => script.status === 'fulfilled' ? [script.value] : []);
            for (const js of scripts) {
                for (const [name, value] of Object.entries(featureValues(js)))
                    if (!(name in values))
                        values[name] = value;
                const token = /["'](AAAAAAA[A-Za-z0-9%_-]{30,})["']/.exec(js)?.[1];
                if (token)
                    authorization = `Bearer ${token}`;
            }
            // Relay metadata alone cannot prove the request method or features.
            pending.push(...scripts.filter(js => /operationName["']?\s*:\s*["']Bookmarks["']/.test(js)));
            for (const js of pending) {
                let config;
                try {
                    config = clientBookmarkConfig(js, values);
                }
                catch {
                    continue;
                }
                if (config && (config.authorization || authorization)) {
                    const result = { scope: identity.scope, route: config.route, features: config.features, authorization: config.authorization ?? authorization, at: Date.now() };
                    await chrome.storage.session.set({ [key]: result });
                    return result;
                }
            }
        }
        throw Object.assign(new Error('Xのブックマーク取得先を確認できません。'), { discovery: true });
    }
    async cleanupBootstrap() {
        const stored = (await chrome.storage.session.get(BOOTSTRAP_TAB_KEY))[BOOTSTRAP_TAB_KEY];
        if (!stored || !Number.isInteger(stored.tabId) || stored.tabId < 0)
            return;
        try {
            await chrome.tabs.remove(stored.tabId);
        }
        catch {
            try {
                await chrome.tabs.get(stored.tabId);
            }
            catch {
                await chrome.storage.session.remove(BOOTSTRAP_TAB_KEY);
                return;
            }
            throw new Error('初回取得用タブを閉じられませんでした。タブを閉じて再試行してください。');
        }
        await chrome.storage.session.remove(BOOTSTRAP_TAB_KEY);
    }
    async bootstrap(identity, originalTabId) {
        const original = await chrome.tabs.get(originalTabId);
        // Only tabs created here are owned and closed. Existing user tabs stay open.
        const tab = await chrome.tabs.create({ windowId: original.windowId, url: ORIGIN + '/i/bookmarks', active: false });
        if (tab.id === undefined)
            throw new Error('初回取得用タブを開けませんでした。');
        let shown = false;
        try {
            await chrome.storage.session.set({ [BOOTSTRAP_TAB_KEY]: { tabId: tab.id } });
            const deadline = Date.now() + 30000;
            const showAfter = Date.now() + 5000;
            let scrollAfter = Date.now() + 3000;
            let scrolls = 0;
            let consideredShowing = false;
            let pending = '一時タブがブックマーク画面に到達していません。';
            while (Date.now() < deadline) {
                await this.check(identity.storeId, identity.scope);
                const live = await chrome.tabs.get(tab.id);
                const url = live.url ?? '';
                if (isLoginUrl(url))
                    throw new Error('Xにログインしてから再試行してください。');
                if (url === ORIGIN + '/i/bookmarks' || url === ORIGIN + '/i/history') {
                    // The document-start reader returns native JSON, never DOM images.
                    let result;
                    try {
                        result = await network(tab.id, 'bootstrap');
                    }
                    catch (error) {
                        if (live.status === 'complete')
                            throw error;
                    }
                    pending = result?.scope ? 'X が表示した初回ブックマーク応答を検出できませんでした。' : 'X のページで通信監視が開始されませんでした。';
                    if (result?.scope) {
                        // X may redirect to /i/history and finish its request before the
                        // selected bookmark tab is mounted. Wait for the scope to settle.
                        if (url === ORIGIN + '/i/history' && !String(JSON.parse(result.scope)[1] ?? '').trim()) {
                            pending = '履歴ページで選択中のタブを確認できませんでした。';
                            await new Promise(resolve => setTimeout(resolve, 250));
                            continue;
                        }
                        try {
                            assertBookmarkScope(url, result.scope);
                        }
                        catch (error) {
                            if (result.page)
                                throw error;
                            pending = '履歴ページでブックマークの選択を確認できませんでした。';
                            await new Promise(resolve => setTimeout(resolve, 250));
                            continue;
                        }
                        await this.captures;
                        await this.check(identity.storeId, identity.scope);
                        const saved = (await chrome.storage.session.get(DIRECT_KEY + identity.storeId))[DIRECT_KEY + identity.storeId];
                        if (saved?.scope === identity.scope && saved.tabId === tab.id && saved.route && validRoute(saved.route) && saved.authorization &&
                            (result.page || graphqlOperation(saved.route) === 'BookmarkTimeline')) {
                            const first = result.page ?? await this.fetchPage(identity.storeId, identity.scope);
                            await chrome.storage.session.set({ [BOOTSTRAP_READY_KEY + identity.storeId]: identity.scope });
                            return first;
                        }
                        if (result.page)
                            pending = '初回応答は取得しましたが、続きに必要な同じタブのX通信設定を確認できませんでした。';
                        else if (result.observedXWebPage)
                            pending = 'Xが続きのページを読み込みましたが、同じタブの通信設定を確認できませんでした。';
                        else if (scrolls)
                            pending = '一時タブをスクロールしましたが、Xの続き取得を検出できませんでした。';
                        else if (shown)
                            pending = '一時タブを表示しましたが、X のブックマーク一覧を取得できませんでした。';
                        // The new history page may mount its tab header while keeping all
                        // bookmark posts unrendered until the tab first becomes visible.
                        if (!result.page && !result.observedXWebPage && !result.xWebTimeline && url === ORIGIN + '/i/history' &&
                            live.status === 'complete' && live.active === false && !consideredShowing && Date.now() >= showAfter) {
                            consideredShowing = true;
                            if ((await chrome.tabs.get(originalTabId).catch(() => undefined))?.active) {
                                await chrome.tabs.update(tab.id, { active: true });
                                shown = true;
                            }
                        }
                        if (!result.page && !result.observedXWebPage && result.xWebTimeline && scrolls < 4 && Date.now() >= scrollAfter) {
                            scrolls++;
                            scrollAfter = Date.now() + 1500;
                            await network(tab.id, 'load-native-next', undefined, result.scope);
                        }
                    }
                }
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            throw new Error(`初回のブックマーク通信を30秒以内に確認できませんでした。 ${pending}`);
        }
        finally {
            if (shown) {
                // Restore the tab we replaced only while the temporary tab is still
                // selected. Closing it must never undo the user's later tab choice.
                try {
                    const previous = await chrome.tabs.get(originalTabId);
                    if (previous.windowId === original.windowId && (await chrome.tabs.get(tab.id)).active) {
                        await chrome.tabs.update(originalTabId, { active: true });
                    }
                }
                catch { /* Chrome selects a remaining tab when the temporary one closes. */ }
            }
            // Also close on timeout, logout, parsing error and failed initialization.
            try {
                await chrome.tabs.remove(tab.id);
            }
            catch {
                let exists = true;
                try {
                    await chrome.tabs.get(tab.id);
                }
                catch {
                    exists = false;
                }
                if (exists)
                    throw new Error('初回取得用タブを閉じられませんでした。');
            }
            await chrome.storage.session.remove(BOOTSTRAP_TAB_KEY);
        }
    }
    async prepare(tabId) {
        await this.recovery;
        await this.cleanupBootstrap();
        const storeId = await this.cookieStore(tabId);
        const identity = await this.identity(storeId);
        // fetch() uses this extension context's default cookie store. Never cross
        // into an incognito store in a spanning extension.
        const expected = chrome.extension.inIncognitoContext ? '1' : '0';
        if (storeId !== expected)
            throw new Error('このブラウザー領域では直接取得を実行できません。通常のウィンドウで実行してください。');
        try {
            // Verify the first real response before reporting that saving has started.
            this.initialPages.set(identity.scope, await this.fetchPage(storeId, identity.scope));
        }
        catch (error) {
            await this.check(storeId, identity.scope);
            const message = error instanceof Error ? error.message : String(error);
            if (/HTTP 429|ログイン/.test(message))
                throw error;
            const readyKey = BOOTSTRAP_READY_KEY + storeId;
            // A learned route that expired or was dropped can only be rebuilt from a native page, so a
            // discovery failure may reinitialize again; other errors after a successful bootstrap stop here.
            if ((await chrome.storage.session.get(readyKey))[readyKey] === identity.scope && !error?.discovery)
                throw error;
            this.initialPages.set(identity.scope, await this.bootstrap(identity, tabId));
        }
        return { storeId, scope: identity.scope };
    }
    // A resumed reader starts from its own cursor and never uses the verified first page.
    discardInitial(scope) { this.initialPages.delete(scope); }
    async check(storeId, expectedScope) {
        if ((await this.identity(storeId)).scope !== expectedScope)
            throw new Error('Xのログイン・アカウントが変わりました。元のアカウントで再開してください。');
    }
    async page(storeId, expectedScope, cursor, resumeTabId) {
        if (!cursor && this.initialPages.has(expectedScope)) {
            await this.check(storeId, expectedScope);
            const page = this.initialPages.get(expectedScope);
            this.initialPages.delete(expectedScope);
            return page;
        }
        try {
            return await this.fetchPage(storeId, expectedScope, cursor);
        }
        catch (error) {
            if (!cursor || resumeTabId === undefined || !error?.discovery)
                throw error;
            // An extension reload clears the learned route, even when the cursor is durable.
            // Use the native initialization response only to learn the route.
            await this.recovery;
            const identity = await this.identity(storeId);
            if (identity.scope !== expectedScope)
                throw new Error('Xのログイン・アカウントが変わりました。取得位置を保持して停止します。');
            const store = (await chrome.cookies.getAllCookieStores()).find(candidate => candidate.id === storeId);
            const tabs = (await Promise.all((store?.tabIds ?? []).map(id => chrome.tabs.get(id).catch(() => undefined)))).filter(tab => tab?.id !== undefined);
            const anchor = tabs.find(tab => tab?.id === resumeTabId && tab.active) ?? tabs.find(tab => tab?.active) ??
                tabs.find(tab => tab?.id === resumeTabId) ?? tabs[0];
            if (anchor?.id === undefined)
                throw error;
            await this.bootstrap(identity, anchor.id);
            return this.fetchPage(storeId, expectedScope, cursor);
        }
    }
    async fetchPage(storeId, expectedScope, cursor) {
        const identity = await this.identity(storeId);
        if (identity.scope !== expectedScope)
            throw new Error('Xのログイン・アカウントが変わりました。取得位置を保持して停止します。');
        const template = await this.template(identity);
        const url = new URL(template.route);
        if (!validRoute(url.toString()))
            throw new Error('ブックマーク以外の取得先は使用できません。');
        const endpointIdentity = await this.routeIdentity(identity, url.href);
        const post = template.method === 'POST';
        const recorded = template.payload?.variables ?? graphqlPayload(url.searchParams.get('variables') ?? '{}');
        const defaults = post || url.origin === 'https://api.x.com' ? {} : { count: 20, includePromotedContent: false };
        const variables = { ...defaults, ...recorded, cursor: cursor ?? (graphqlOperation(url.href) === 'BookmarkTimeline' ? null : undefined) };
        if (!post)
            url.searchParams.set('variables', JSON.stringify(variables));
        if (!post && url.origin === ORIGIN)
            url.searchParams.set('features', JSON.stringify(template.bookmarkFeatures ?? template.features ?? {}));
        let response;
        try {
            response = await this.request(url.toString(), { credentials: 'include', redirect: 'error', ...(post ? { method: 'POST', body: JSON.stringify({ ...template.payload, variables }) } : {}), headers: {
                    ...(post ? { 'content-type': 'application/json' } : {}),
                    authorization: template.authorization, 'x-csrf-token': endpointIdentity.csrf,
                    ...(url.origin === ORIGIN ? { 'x-twitter-auth-type': 'OAuth2Session', 'x-twitter-active-user': 'yes' } : {}),
                    ...template.clientHeaders,
                } });
        }
        catch (error) {
            // Keep learned settings for rate limits, server errors, timeouts and network
            // failures; only a rejected request means the operation or token is stale.
            const status = error?.status;
            if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429)
                await chrome.storage.session.remove(DIRECT_KEY + storeId);
            if (cursor && (status === 401 || status === 403)) {
                throw new Error(`Xがブックマークの続きの取得を拒否しました（HTTP ${status}）。取得位置を保持しました。Xのログイン状態を確認して再試行してください。`);
            }
            throw error;
        }
        try {
            const body = await response.json();
            await this.check(storeId, expectedScope);
            await this.routeIdentity(identity, url.href);
            return parseBookmarkPage(body, cursor);
        }
        catch (error) {
            await chrome.storage.session.remove(DIRECT_KEY + storeId);
            throw error;
        }
    }
}
export const directBookmarks = new DirectBookmarks();
