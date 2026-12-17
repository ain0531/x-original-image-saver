"use strict";
// MAIN world: use the logged-in Web client's configuration. Never export credentials.
(() => {
    const host = window;
    const version = 12;
    if (host.__xOriginalBookmarkFolders?.version === version)
        return;
    const request = window.fetch.bind(window);
    let headers;
    let account = '';
    const configs = new Map();
    const folderReads = new Map();
    const nativeBookmarks = new Map();
    const publicTemplates = () => Object.fromEntries([...configs].map(([operation, config]) => [operation, { ...config, variables: typeof config.variables.count === 'number' ? { count: config.variables.count } : {} }]));
    const cookie = (name) => document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1) ?? '';
    const session = () => cookie('twid') + ':' + cookie('ct0');
    const userId = () => { try {
        return /^"?u=(\d+)"?$/.exec(decodeURIComponent(cookie('twid')))?.[1];
    }
    catch {
        return;
    } };
    const reset = () => { const next = session(); if (next !== account) {
        account = next;
        headers = undefined;
        configs.clear();
        folderReads.clear();
        nativeBookmarks.clear();
    } };
    function bookmarkTicket(raw, body) {
        if (operationOf(raw) !== 'CreateBookmark' || typeof body !== 'string')
            return;
        try {
            const id = JSON.parse(body)?.variables?.tweet_id;
            if (typeof id !== 'string' || !/^\d+$/.test(id))
                return;
            reset();
            let finish, fail;
            const finished = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
            void finished.catch(() => { });
            nativeBookmarks.set(id, { account: session(), at: Date.now(), finished });
            return { finish, fail };
        }
        catch {
            return;
        }
    }
    const operationOf = (raw) => {
        try {
            const url = new URL(raw, location.href);
            if (url.username || url.password || url.hash)
                return;
            if (url.origin === location.origin)
                return /^\/i\/api\/graphql\/[\w-]+\/(\w+)$/.exec(url.pathname)?.[1];
            if (url.origin === 'https://api.x.com')
                return /^\/(?:i\/api\/)?graphql\/[\w-]+\/(\w+)$/.exec(url.pathname)?.[1];
        }
        catch {
            return;
        }
    };
    const routeId = (url) => /\/([\w-]+)\/\w+$/.exec(url.pathname)?.[1];
    function folderReadKey(raw, captured, method) {
        if (method !== 'GET' || !cookie('ct0') || captured.get('x-csrf-token') !== cookie('ct0') ||
            !captured.get('authorization')?.startsWith('Bearer ') || captured.has('x-guest-token') || captured.has('x-act-as-user-id'))
            return;
        const operation = operationOf(raw);
        if (operation !== 'bookmarksAddToFolderQuery' && operation !== 'bookmarksAddToFolderFoldersQuery')
            return;
        const url = new URL(raw, location.href);
        if (url.origin !== 'https://api.x.com')
            return;
        try {
            const variables = JSON.parse(url.searchParams.get('variables') ?? '{}');
            if (!variables || typeof variables !== 'object' || Array.isArray(variables))
                return;
            if (operation === 'bookmarksAddToFolderFoldersQuery')
                return Object.keys(variables).length === 0 ? '' : undefined;
            if (typeof variables?.tweetId === 'string' && /^\d+$/.test(variables.tweetId))
                return variables.tweetId;
        }
        catch { /* Only a known native read can inform the diagnostic. */ }
    }
    function capture(raw, captured, body) {
        reset();
        const operation = operationOf(raw);
        if (!operation || !cookie('ct0') || captured.get('x-csrf-token') !== cookie('ct0') || !captured.get('authorization')?.startsWith('Bearer '))
            return;
        headers = new Headers(captured);
        // Transaction IDs are request-specific; never reuse one for a different operation.
        headers.delete('x-client-transaction-id');
        if (!['BookmarkFoldersSlice', 'bookmarkTweetToFolder'].includes(operation))
            return;
        try {
            const url = new URL(raw, location.href);
            const payload = typeof body === 'string' ? JSON.parse(body) : undefined;
            const variables = payload?.variables ?? JSON.parse(url.searchParams.get('variables') ?? '{}');
            const features = payload?.features ?? (url.searchParams.has('features') ? JSON.parse(url.searchParams.get('features')) : undefined);
            const queryId = payload?.queryId === routeId(url) ? payload.queryId : undefined;
            configs.set(operation, { url: url.origin + url.pathname, variables, features, ...(payload ? { method: 'POST', queryId } : {}) });
        }
        catch { /* Invalid native payload is not a usable template. */ }
    }
    window.fetch = async (input, init) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const before = session();
        const at = Date.now();
        let body = init?.body;
        if (body === undefined && input instanceof Request && input.method === 'POST' && ['BookmarkFoldersSlice', 'bookmarkTweetToFolder', 'CreateBookmark'].includes(operationOf(raw) ?? '')) {
            try {
                body = await input.clone().text();
            }
            catch { /* Native fetch still proceeds. */ }
        }
        const ticket = bookmarkTicket(raw, body);
        let response;
        try {
            response = await request(input, init);
            if (ticket) {
                if (!response.ok)
                    ticket.fail(new Error('Xの通常ブックマーク保存が失敗しました。再試行してください。'));
                else
                    void response.clone().json().then(value => {
                        if (value.errors?.length || value.data?.tweet_bookmark_put !== 'Done')
                            ticket.fail(new Error('Xの通常ブックマーク保存を確認できません。再試行してください。'));
                        else
                            ticket.finish();
                    }).catch(() => ticket.fail(new Error('Xの通常ブックマーク保存を確認できません。')));
            }
        }
        catch (error) {
            ticket?.fail(new Error('Xの通常ブックマーク通信が失敗しました。'));
            throw error;
        }
        if (response.ok && before === session()) {
            const captured = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
            capture(raw, captured, body);
            const key = folderReadKey(raw, captured, (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase());
            if (key !== undefined)
                void response.clone().json().then(body => {
                    reset();
                    if (before !== account || (folderReads.get(key)?.at ?? 0) > at)
                        return;
                    folderReads.delete(key);
                    folderReads.set(key, { at, timedOut: Array.isArray(body?.errors) && transient(body.errors) });
                    while (folderReads.size > 20)
                        folderReads.delete(folderReads.keys().next().value);
                }).catch(() => { });
        }
        return response;
    };
    const nativeOpen = XMLHttpRequest.prototype.open, nativeHeader = XMLHttpRequest.prototype.setRequestHeader, nativeSend = XMLHttpRequest.prototype.send;
    const pending = new WeakMap();
    XMLHttpRequest.prototype.open = function (method, url, ...args) {
        pending.delete(this);
        if (operationOf(String(url)))
            pending.set(this, { url: String(url), headers: new Headers(), account: session() });
        return nativeOpen.call(this, method, url, ...args);
    };
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) { pending.get(this)?.headers.set(name, value); return nativeHeader.call(this, name, value); };
    XMLHttpRequest.prototype.send = function (body) {
        const item = pending.get(this);
        const ticket = item && bookmarkTicket(item.url, body);
        if (ticket) {
            this.addEventListener('load', () => {
                try {
                    const value = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
                    if (this.status >= 200 && this.status < 300 && !value.errors?.length && value.data?.tweet_bookmark_put === 'Done')
                        ticket.finish();
                    else
                        ticket.fail(new Error('Xの通常ブックマーク保存が失敗しました。'));
                }
                catch {
                    ticket.fail(new Error('Xの通常ブックマーク保存を確認できません。'));
                }
            }, { once: true });
            for (const event of ['error', 'abort', 'timeout'])
                this.addEventListener(event, () => ticket.fail(new Error('Xの通常ブックマーク通信が失敗しました。')), { once: true });
        }
        if (item)
            this.addEventListener('load', () => { if (this.status >= 200 && this.status < 300 && item.account === session())
                capture(item.url, item.headers, body); }, { once: true });
        return nativeSend.call(this, body);
    };
    function errorDetail(errors) {
        if (!Array.isArray(errors))
            return '';
        return errors.slice(0, 3).map(error => {
            const code = error?.extensions?.code ?? error?.code;
            let message = typeof error?.message === 'string' ? error.message : '';
            // Only server error messages are shown, never response bodies or credentials.
            for (const secret of [headers?.get('authorization'), headers?.get('authorization')?.replace(/^Bearer /, ''), cookie('ct0'), cookie('auth_token'), cookie('twid')]) {
                if (secret)
                    message = message.split(secret).join('[非表示]');
            }
            message = message.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [非表示]').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 240);
            const safeCode = typeof code === 'number' && Number.isFinite(code) || typeof code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? String(code) : '';
            return [safeCode ? `code ${safeCode}` : '', message].filter(Boolean).join(': ');
        }).filter(Boolean).join(' / ');
    }
    // X intermittently answers folder reads with GraphQL code 29 "Timeout" (HTTP 200).
    // Reads are idempotent, so retry those with backoff; mutations are never resent.
    const transient = (errors) => errors.length > 0 && errors.every(error => String(error?.extensions?.code ?? error?.code) === '29');
    const hasFolderItems = (body) => Array.isArray(body?.data?.viewer?.user_results?.result?.bookmark_collections_slice?.items);
    async function json(url, init, stage, usable, check) {
        const delays = init.method && init.method !== 'GET' ? [] : [500, 1500, 3000, 6000];
        for (let attempt = 0;; attempt++) {
            check();
            try {
                return await jsonOnce(url, init, stage, usable);
            }
            catch (error) {
                if (!(error instanceof TransientError) || !delays.length)
                    throw error;
                if (attempt >= delays.length)
                    throw new Error(`${error.message}。Xの応答が回復してから再試行してください。`);
                await new Promise(resolve => setTimeout(resolve, delays[attempt]));
            }
        }
    }
    class TransientError extends Error {
    }
    async function jsonOnce(url, init, stage, usable) {
        const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
        try {
            const requestHeaders = new Headers(init.headers);
            requestHeaders.set('content-type', 'application/json');
            const response = await request(url, { ...init, headers: requestHeaders, signal: controller.signal, redirect: 'error' });
            let body;
            try {
                body = await response.json();
            }
            catch { /* Non-JSON HTTP failures still identify the stage and status. */ }
            const errors = Array.isArray(body?.errors) ? body.errors : [];
            const detail = errorDetail(errors);
            const folderAccessDenied = errors.some(error => String(error?.extensions?.code ?? error?.code) === '37' && /not authorized to use bookmark collections/i.test(error?.message ?? ''));
            if (folderAccessDenied) {
                throw new Error(`Xがフォルダ通信を拒否しました（${stage}・code 37）。通常のブックマークは維持されています。契約状態だけでは原因を特定できないため、拡張の認証・通信条件の調査が必要です。`);
            }
            if (!response.ok || errors.length && !usable(body)) {
                throw new (response.ok && transient(errors) ? TransientError : Error)(`Xの${stage}に失敗しました（HTTP ${response.status}・${operationOf(url)}）${detail ? ': ' + detail : '。'}`);
            }
            if (!body || typeof body !== 'object')
                throw new Error(`Xの${stage}の応答を読み取れません（HTTP ${response.status}）。`);
            return body;
        }
        finally {
            clearTimeout(timer);
        }
    }
    function folderListRequest(config, variables) {
        const url = new URL(config.url);
        if (config.method === 'POST')
            return { url, init: { method: 'POST', body: JSON.stringify({ variables, features: config.features, queryId: config.queryId }) } };
        url.searchParams.set('variables', JSON.stringify(variables));
        if (config.features)
            url.searchParams.set('features', JSON.stringify(config.features));
        return { url, init: {} };
    }
    async function discover(required) {
        if (configs.has(required) && headers)
            return;
        const scriptUrls = Array.from(document.scripts, script => script.src);
        const candidates = [...scriptUrls, ...performance.getEntriesByType('resource').map(item => item.name)];
        // X's inline Webpack runtime has the current numeric chunk/name/hash maps.
        // Parse its literal mappings; never execute downloaded code or guess hashes.
        const main = scriptUrls.find(raw => /^https:\/\/abs\.twimg\.com\/responsive-web\/[A-Za-z0-9_/-]+\/main\.[A-Za-z0-9]+\.js$/.test(raw));
        if (main) {
            const base = main.slice(0, main.lastIndexOf('/') + 1);
            for (const script of Array.from(document.scripts)) {
                if (script.src)
                    continue;
                const runtime = /\.u=([\s\S]*?)(?=,[A-Za-z_$][\w$]*\.[A-Za-z_$])/.exec(script.textContent ?? '')?.[1];
                if (!runtime)
                    continue;
                const suffix = /\}\)\[[A-Za-z_$][\w$]*\]\+"([a-z]?\.js)"/.exec(runtime)?.[1];
                if (!suffix)
                    continue;
                for (const match of runtime.matchAll(/(\d+):"([A-Za-z0-9_.~-]*Bookmark[A-Za-z0-9_.~-]*)"/g)) {
                    const hash = new RegExp('(?:[,{])' + match[1] + ':"([a-f0-9]{8,})"').exec(runtime)?.[1];
                    if (hash)
                        candidates.push(base + match[2] + '.' + hash + suffix);
                }
            }
        }
        const assets = [...new Set(candidates)].filter(raw => {
            try {
                const url = new URL(raw);
                return url.origin === 'https://abs.twimg.com' && /^\/responsive-web\/[A-Za-z0-9_./~-]+\.js$/.test(url.pathname) && !url.search && /Bookmark/.test(url.pathname);
            }
            catch {
                return false;
            }
        }).sort((a, b) => Number(!a.includes('shared~bundle.BookmarkFolders~bundle.Bookmarks.')) - Number(!b.includes('shared~bundle.BookmarkFolders~bundle.Bookmarks.'))).slice(0, 12);
        for (const asset of assets) {
            const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
            let source;
            try {
                const response = await request(asset, { credentials: 'omit', redirect: 'error', signal: controller.signal });
                if (!response.ok)
                    continue;
                source = await response.text();
            }
            finally {
                clearTimeout(timer);
            }
            for (const operation of ['BookmarkFoldersSlice', 'bookmarkTweetToFolder']) {
                if (configs.has(operation))
                    continue;
                const match = new RegExp('queryId:"([A-Za-z0-9_-]+)",operationName:"' + operation + '"').exec(source);
                if (!match)
                    continue;
                const nextOperation = source.indexOf('queryId:', match.index + match[0].length);
                const section = source.slice(match.index, nextOperation < 0 ? match.index + 6000 : nextOperation);
                const switches = /featureSwitches:\[([^\]]*)\]/.exec(section);
                // Only synthesize operations with no unknown required feature flags.
                if (!switches || switches[1].trim())
                    continue;
                configs.set(operation, { url: location.origin + '/i/api/graphql/' + match[1] + '/' + operation, variables: {} });
            }
            if (configs.has(required) && headers)
                return;
        }
    }
    let busy = false;
    host.__xOriginalBookmarkFolders = async (operation, expectedCsrf, folderId, postId, templates, expectedUserId, nativeHeaders, apiCsrf) => {
        if (busy)
            return { ok: false, error: 'フォルダ操作中です。完了してから再試行してください。' };
        busy = true;
        try {
            reset();
            const initial = session();
            if (nativeHeaders && Object.keys(nativeHeaders).length) {
                if (!nativeHeaders.authorization?.startsWith('Bearer ') || nativeHeaders['x-csrf-token'] !== expectedCsrf)
                    throw new Error('X標準通信とフォルダ通信の認証情報が一致しません。');
                headers = new Headers();
                for (const name of ['authorization', 'x-csrf-token', 'x-twitter-auth-type', 'x-twitter-active-user', 'x-twitter-client-language', 'x-act-as-user-id']) {
                    if (nativeHeaders[name])
                        headers.set(name, nativeHeaders[name]);
                }
            }
            const check = () => {
                if (!expectedCsrf || cookie('ct0') !== expectedCsrf || session() !== initial || expectedUserId && userId() !== expectedUserId)
                    throw new Error('Xのアカウントが変わりました。再読み込みしてください。');
                const delegated = headers?.get('x-act-as-user-id');
                if (delegated && delegated !== userId())
                    throw new Error('Xの操作対象アカウントとログイン中のアカウントが一致しません。代理操作ではフォルダ登録先を確認できません。');
            };
            const checkViewer = (body) => {
                const viewer = body?.data?.viewer?.user_results?.result?.rest_id;
                if (viewer !== undefined && (typeof viewer !== 'string' || viewer !== userId()))
                    throw new Error('Xが別アカウントのフォルダ一覧を返しました。登録を停止しました。');
            };
            const requestHeaders = (url) => {
                const selected = new Headers(headers);
                if (url.origin === 'https://api.x.com') {
                    if (!apiCsrf)
                        throw new Error('XのAPIとページのログイン・アカウントが一致しません。');
                    selected.set('x-csrf-token', apiCsrf);
                }
                return selected;
            };
            check();
            // Only public operation metadata is cached. Observed authentication is
            // supplied separately after the background verifies this login's scope.
            for (const name of ['BookmarkFoldersSlice', 'bookmarkTweetToFolder']) {
                const seed = templates?.[name];
                if (configs.has(name) || !seed || operationOf(seed.url) !== name)
                    continue;
                const features = seed.features;
                if (features && (typeof features !== 'object' || Object.values(features).some(value => typeof value !== 'boolean')))
                    continue;
                const url = new URL(seed.url, location.href);
                const queryId = seed.queryId === routeId(url) ? seed.queryId : undefined;
                configs.set(name, { url: url.origin + url.pathname, variables: typeof seed.variables?.count === 'number' ? { count: seed.variables.count } : {}, features, method: seed.method === 'POST' ? 'POST' : undefined, queryId });
            }
            if (operation !== 'list' && operation !== 'add')
                throw new Error('フォルダ操作が不正です。');
            await discover(operation === 'list' ? 'BookmarkFoldersSlice' : 'bookmarkTweetToFolder');
            check();
            const config = configs.get(operation === 'list' ? 'BookmarkFoldersSlice' : 'bookmarkTweetToFolder');
            if (!config && ['', postId ?? ''].some(key => {
                const read = folderReads.get(key);
                return read?.timedOut && Date.now() - read.at < 300000;
            })) {
                throw new Error('X標準のフォルダ取得がタイムアウトしました（code 29）。Xでフォルダ一覧が表示されてから再試行してください。');
            }
            if (!headers)
                throw new Error('Xの認証情報を自動取得できませんでした。ログイン状態を確認して再取得してください。');
            if (!config)
                throw new Error('Xのフォルダ操作情報を自動取得できませんでした。Xのページを再読み込みして再試行してください。');
            if (operation === 'list') {
                const folders = [], seen = new Set();
                let cursor;
                for (let page = 0; page < 100; page++) {
                    check();
                    const variables = { ...config.variables };
                    delete variables.cursor;
                    delete variables.tweet_id;
                    if (cursor)
                        variables.cursor = cursor;
                    const { url, init } = folderListRequest(config, variables);
                    const body = await json(url.href, { ...init, credentials: 'include', headers: requestHeaders(url), cache: 'no-store' }, 'フォルダ一覧取得', hasFolderItems, check);
                    check();
                    checkViewer(body);
                    const slice = body.data?.viewer?.user_results?.result?.bookmark_collections_slice;
                    if (!Array.isArray(slice?.items))
                        throw new Error('フォルダ一覧を確認できません。Xのブックマーク画面で利用状態を確認してください。');
                    for (const item of slice.items) {
                        if (typeof item.id !== 'string' || !/^\d+$/.test(item.id) || typeof item.name !== 'string')
                            throw new Error('Xのフォルダ情報の形式が変わりました。');
                        if (!folders.some(folder => folder.id === item.id))
                            folders.push({ id: item.id, name: item.name });
                    }
                    cursor = slice.slice_info?.next_cursor ?? slice.next_cursor;
                    if (!cursor || cursor === '0')
                        return { ok: true, folders, templates: publicTemplates() };
                    if (typeof cursor !== 'string' || seen.has(cursor))
                        break;
                    seen.add(cursor);
                }
                throw new Error('フォルダ一覧を最後まで取得できません。');
            }
            if (operation !== 'add' || !/^\d+$/.test(folderId ?? '') || !/^\d+$/.test(postId ?? ''))
                throw new Error('保存対象が不正です。');
            const native = nativeBookmarks.get(postId);
            if (native && native.account === initial && Date.now() - native.at < 30000) {
                let timer;
                try {
                    await Promise.race([native.finished, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Xの通常ブックマーク保存が時間切れになりました。')), 15000); })]);
                }
                finally {
                    clearTimeout(timer);
                }
                check();
            }
            await discover('BookmarkFoldersSlice');
            check();
            const listConfig = configs.get('BookmarkFoldersSlice');
            if (!listConfig)
                throw new Error('フォルダ登録を確認するための情報を取得できません。');
            check();
            const endpoint = new URL(config.url);
            const mutationHeaders = requestHeaders(endpoint);
            const queryId = config.queryId ?? (endpoint.origin === location.origin ? routeId(endpoint) : undefined);
            const body = await json(config.url, { method: 'POST', credentials: 'include', headers: mutationHeaders, body: JSON.stringify({ variables: { bookmark_collection_id: folderId, tweet_id: postId }, features: config.features, queryId }) }, 'フォルダ登録', value => value?.data?.bookmark_collection_tweet_put === 'Done', check);
            check();
            if (body.data?.bookmark_collection_tweet_put !== 'Done')
                throw new Error('指定フォルダへの登録を確認できません。Xで状態を確認して再試行してください。');
            // X's native folder picker requests tweet_id and reads contains_requested_tweet.
            // Read that membership back instead of treating an optimistic bookmark UI as success.
            for (let attempt = 0; attempt < 3; attempt++) {
                let cursor;
                const seen = new Set();
                for (let page = 0; page < 100; page++) {
                    check();
                    const { url, init } = folderListRequest(listConfig, { tweet_id: postId, ...(cursor ? { cursor } : {}) });
                    const verified = await json(url.href, { ...init, credentials: 'include', headers: requestHeaders(url), cache: 'no-store' }, 'フォルダ登録確認', hasFolderItems, check);
                    check();
                    checkViewer(verified);
                    const slice = verified.data?.viewer?.user_results?.result?.bookmark_collections_slice;
                    const folder = Array.isArray(slice?.items) ? slice.items.find((item) => item.id === folderId) : undefined;
                    if (folder?.contains_requested_tweet === true) {
                        return { ok: true, verified: true, ...(typeof folder.name === 'string' ? { folderName: folder.name } : {}), templates: publicTemplates() };
                    }
                    if (folder)
                        break;
                    cursor = slice?.slice_info?.next_cursor ?? slice?.next_cursor;
                    if (!cursor || cursor === '0')
                        break;
                    if (typeof cursor !== 'string' || seen.has(cursor) || page === 99)
                        throw new Error('フォルダ所属の確認を最後まで取得できません。');
                    seen.add(cursor);
                }
                if (attempt < 2)
                    await new Promise(resolve => setTimeout(resolve, 300));
            }
            throw new Error('Xから追加完了の応答がありましたが、指定フォルダ内に投稿を確認できません。再試行してください。');
        }
        catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
        finally {
            busy = false;
        }
    };
    host.__xOriginalBookmarkFolders.version = version;
    host.__xOriginalBookmarkOnDetail = async (id, csrf) => {
        const initial = session();
        const isTarget = () => location.pathname.match(/\/status\/(\d+)\/?$/)?.[1] === id;
        const check = () => {
            if (!isTarget() || !csrf || cookie('ct0') !== csrf || session() !== initial)
                throw new Error('投稿・アカウントが変わりました。再度お試しください。');
        };
        const action = (saved) => {
            const dom = globalThis.__xPostDom;
            const article = dom?.postContainers(dom.timelineRoot(document)).find(candidate => dom.postId(candidate) === id);
            return article ? dom.control(article, saved ? 'removeBookmark' : 'bookmark') : undefined;
        };
        const delay = () => new Promise(resolve => setTimeout(resolve, 100));
        try {
            check();
            for (let attempt = 0; attempt < 80; attempt++) {
                check();
                if (action(true))
                    return { ok: true };
                const button = action(false);
                if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
                    reset();
                    nativeBookmarks.delete(id);
                    button.click();
                    for (let pending = 0; pending < 100; pending++) {
                        check();
                        const ticket = nativeBookmarks.get(id);
                        if (ticket?.account !== initial) {
                            await delay();
                            continue;
                        }
                        let timer;
                        try {
                            await Promise.race([ticket.finished, new Promise((_, reject) => {
                                    timer = setTimeout(() => reject(new Error('Xのブックマーク保存が時間切れになりました。')), 10000);
                                })]);
                        }
                        finally {
                            clearTimeout(timer);
                        }
                        check();
                        return { ok: true };
                    }
                    throw new Error('投稿詳細からのブックマーク通信を確認できません。Xで保存状態を確認してください。');
                }
                await delay();
            }
            throw new Error('投稿詳細にブックマークボタンが見つかりません。');
        }
        catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    };
})();
