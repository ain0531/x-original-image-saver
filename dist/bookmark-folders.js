import { directBookmarks } from './direct-bookmarks.js';
import { graphqlOperation, graphqlUrls, isLoginUrl } from './x-client.js';
export const BOOKMARK_FOLDER_KEY = 'specialSaveBookmarkFolders';
export class BookmarkFolders {
    constructor() {
        this.captures = Promise.resolve();
        // X rejects overlapping folder requests, so consecutive special saves (and
        // option-page listings) reach X one at a time in arrival order.
        this.queue = Promise.resolve();
        this.authentication = new Map();
        // Observe the actual Web client's headers even when its fetch reference was
        // bound before our MAIN-world observer installed. Never replay transaction IDs.
        chrome.webRequest.onBeforeSendHeaders.addListener(details => {
            const operation = graphqlOperation(details.url);
            if (details.tabId < 0 || !operation || ['BookmarkFoldersSlice', 'bookmarkTweetToFolder'].includes(operation))
                return;
            this.captures = this.captures.then(async () => {
                const identity = await directBookmarks.login(details.tabId);
                const captured = Object.fromEntries((details.requestHeaders ?? []).map(item => [item.name.toLowerCase(), item.value ?? '']));
                if (!captured.authorization?.startsWith('Bearer ') || captured['x-csrf-token'] !== identity.csrf || captured['x-guest-token'])
                    return;
                const headers = {};
                for (const name of ['authorization', 'x-csrf-token', 'x-twitter-auth-type', 'x-twitter-active-user', 'x-twitter-client-language', 'x-act-as-user-id']) {
                    if (captured[name])
                        headers[name] = captured[name];
                }
                this.authentication.set(identity.scope, { at: Date.now(), headers });
            }).catch(() => { });
        }, { urls: graphqlUrls }, ['requestHeaders']);
    }
    async nativeHeaders(identity) {
        const current = async () => {
            await this.captures;
            await directBookmarks.check(identity.storeId, identity.scope);
            const saved = this.authentication.get(identity.scope);
            return saved && Date.now() - saved.at < 300000 && saved.headers['x-csrf-token'] === identity.csrf ? saved.headers : undefined;
        };
        const saved = await current();
        if (saved)
            return saved;
        // A short native page load establishes the client's real authentication
        // without requiring the user to open a folder picker or replay a request.
        const tab = await chrome.tabs.create({ url: 'https://x.com/home', active: false });
        try {
            for (let attempt = 0; attempt < 100; attempt++) {
                const observed = await current();
                if (observed)
                    return observed;
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            throw new Error('X標準通信の認証情報を自動取得できませんでした。フォルダ通信は開始していません。');
        }
        finally {
            if (tab.id !== undefined)
                await chrome.tabs.remove(tab.id).catch(() => { });
        }
    }
    serial(task) {
        const result = this.queue.then(task);
        this.queue = result.catch(() => { });
        return result;
    }
    async clear() { await chrome.storage.local.remove(BOOKMARK_FOLDER_KEY); return {}; }
    async settingsAccount(tabId, identity) {
        const cookies = await chrome.cookies.getAll({ url: 'https://x.com/', storeId: identity.storeId });
        await directBookmarks.check(identity.storeId, identity.scope);
        const twid = cookies.find(cookie => cookie.name === 'twid')?.value;
        let userId;
        try {
            userId = twid ? /^"?u=(\d+)"?$/.exec(decodeURIComponent(twid))?.[1] : undefined;
        }
        catch { /* Older sessions can still use their verified login key. */ }
        return userId ? `x-bookmark-account:${identity.storeId}:${userId}` : identity.scope;
    }
    async selection(account, legacyScope) {
        const stored = ((await chrome.storage.local.get(BOOKMARK_FOLDER_KEY))[BOOKMARK_FOLDER_KEY] ?? {});
        const selected = stored[account] ?? stored[legacyScope];
        if (selected && account !== legacyScope && !stored[account]) {
            stored[account] = selected;
            delete stored[legacyScope];
            await chrome.storage.local.set({ [BOOKMARK_FOLDER_KEY]: stored });
        }
        return selected;
    }
    async run(tabId, operation, identity, folderId, postId) {
        await directBookmarks.check((await directBookmarks.login(tabId)).storeId, identity.scope);
        const cacheKey = 'bookmarkFolderTemplates:' + identity.scope;
        const cached = (await chrome.storage.session.get(cacheKey))[cacheKey];
        // Chrome requires JSON-serializable arguments, including nested properties.
        const templates = JSON.parse(JSON.stringify(cached && Date.now() - cached.at < 3600000 ? cached.templates ?? {} : {}));
        const account = await this.settingsAccount(tabId, identity);
        const expectedUserId = /^x-bookmark-account:[^:]+:(\d+)$/.exec(account)?.[1] ?? '';
        const nativeHeaders = await this.nativeHeaders(identity);
        const apiCsrf = await directBookmarks.routeIdentity(identity, 'https://api.x.com/').then(value => value.csrf, () => '');
        // Install lazily too: pages that were already open when the extension updated
        // need no manual visit to X's folder picker. The reader is versioned/idempotent.
        await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['dist/post-dom.js', 'dist/bookmark-folder-reader.js'] });
        const results = await chrome.scripting.executeScript({
            target: { tabId }, world: 'MAIN',
            func: async (operation, csrf, folderId, postId, templates, expectedUserId, nativeHeaders, apiCsrf) => {
                const reader = window.__xOriginalBookmarkFolders;
                if (!reader)
                    throw new Error('Xのフォルダ取得処理を開始できませんでした。再試行してください。');
                return reader(operation, csrf, folderId, postId, templates, expectedUserId, nativeHeaders, apiCsrf);
            }, args: [operation, identity.csrf, folderId ?? '', postId ?? '', templates, expectedUserId, nativeHeaders, apiCsrf],
        });
        const current = await directBookmarks.login(tabId);
        if (current.scope !== identity.scope)
            throw new Error('処理中にXのアカウントが変わりました。再読み込みしてください。');
        const result = results[0]?.result;
        if (!result?.ok)
            throw new Error(result?.error ?? 'Xのフォルダ操作の応答を確認できません。');
        if (result.templates)
            await chrome.storage.session.set({ [cacheKey]: { at: Date.now(), templates: result.templates } });
        return result;
    }
    list(tabId) { return this.serial(() => this.listNow(tabId)); }
    select(tabId, expectedAccount, folderId) { return this.serial(() => this.selectNow(tabId, expectedAccount, folderId)); }
    add(tabId, postId) { return this.serial(() => this.addNow(tabId, postId)); }
    bookmark(tabId, postId) {
        return this.serial(async () => {
            const identity = await directBookmarks.login(tabId);
            const source = await chrome.tabs.get(tabId);
            const detail = await chrome.tabs.create({ windowId: source.windowId, url: `https://x.com/i/web/status/${postId}`, active: false });
            if (detail.id === undefined)
                throw new Error('Xの投稿詳細を開けませんでした。');
            try {
                for (let attempt = 0; attempt < 60; attempt++) {
                    const tab = await chrome.tabs.get(detail.id);
                    if (isLoginUrl(tab.url ?? ''))
                        throw new Error('Xにログインしてから再試行してください。');
                    const url = tab.url && new URL(tab.url);
                    if (url && url.origin === 'https://x.com' && url.pathname.match(/\/status\/(\d+)\/?$/)?.[1] === postId) {
                        const current = await directBookmarks.login(detail.id);
                        if (current.scope !== identity.scope || current.csrf !== identity.csrf)
                            throw new Error('Xのアカウントが変わりました。再度お試しください。');
                        const [injected] = await chrome.scripting.executeScript({
                            target: { tabId: detail.id }, world: 'MAIN',
                            func: (id, csrf) => {
                                const save = window.__xOriginalBookmarkOnDetail;
                                return typeof save === 'function' ? save(id, csrf) : null;
                            }, args: [postId, identity.csrf],
                        });
                        if (injected?.result) {
                            if (!injected.result.ok)
                                throw new Error(injected.result.error ?? '投稿詳細からのブックマーク追加を確認できません。');
                            await directBookmarks.check(identity.storeId, identity.scope);
                            return { verified: true };
                        }
                    }
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
                throw new Error('Xの投稿詳細を読み込めませんでした。投稿を開けるか確認してください。');
            }
            finally {
                await chrome.tabs.remove(detail.id).catch(() => { });
            }
        });
    }
    async listNow(tabId) {
        const identity = await directBookmarks.login(tabId);
        const account = await this.settingsAccount(tabId, identity);
        const result = await this.run(tabId, 'list', identity);
        return { folders: result.folders, account, selected: await this.selection(account, identity.scope) };
    }
    async selectNow(tabId, expectedAccount, folderId) {
        const current = await this.listNow(tabId);
        if (current.account !== expectedAccount)
            throw new Error('Xのアカウントが変わりました。一覧を読み込み直してください。');
        const folder = current.folders.find(folder => folder.id === folderId);
        if (folderId && !folder)
            throw new Error('指定されたフォルダは存在しません。一覧を更新してください。');
        const stored = ((await chrome.storage.local.get(BOOKMARK_FOLDER_KEY))[BOOKMARK_FOLDER_KEY] ?? {});
        if (folder)
            stored[current.account] = folder;
        else
            delete stored[current.account];
        await chrome.storage.local.set({ [BOOKMARK_FOLDER_KEY]: stored });
        return { selected: folder };
    }
    async addNow(tabId, postId) {
        const identity = await directBookmarks.login(tabId);
        const account = await this.settingsAccount(tabId, identity);
        const selected = await this.selection(account, identity.scope);
        if (!selected)
            return { configured: false };
        // The destination was validated when selected. The reader verifies the exact
        // folder and post after registration, without depending on an unfiltered list.
        const result = await this.run(tabId, 'add', identity, selected.id, postId);
        if (result.verified !== true)
            throw new Error('指定フォルダ内への保存を確認できません。再試行してください。');
        const folder = typeof result.folderName === 'string' ? { ...selected, name: result.folderName } : selected;
        return { configured: true, folder };
    }
}
