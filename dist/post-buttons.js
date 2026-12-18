"use strict";
// Special save uses X's own controls. Local save targets this article's post ID.
(() => {
    const instance = globalThis;
    if (instance.__xOriginalPostButtons)
        return;
    instance.__xOriginalPostButtons = true;
    const { timelineRoot, postContainers, postId, actionBar, control, owns } = __xPostDom;
    const marker = 'data-x-original-save';
    const wrapMarker = 'data-x-original-save-wrap';
    let stopped = false;
    let scheduled;
    const busy = new Set();
    const specialStatus = new Map();
    const confirmedBookmarks = new WeakMap();
    let sharing = false;
    const localBusy = new WeakSet();
    const folderKey = 'specialSaveBookmarkFolders';
    let folderConfigured = false;
    const folderReady = chrome.storage.local.get(folderKey).then(stored => {
        folderConfigured = Object.keys(stored[folderKey] ?? {}).length > 0;
        schedule();
    });
    // Keep storage failures visible when the user next requests a save.
    void folderReady.catch(() => { });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[folderKey])
            return;
        folderConfigured = Object.keys(changes[folderKey].newValue ?? {}).length > 0;
        specialStatus.clear();
        schedule();
    });
    const observer = new MutationObserver(records => {
        if (records.some(record => record.type === 'childList' || ['data-testid', 'aria-label', 'href'].includes(record.attributeName ?? '')
            || (record.attributeName === 'aria-pressed' && record.target.closest?.(`[${marker}]`) == null)
            || (record.target instanceof Element && record.target.matches(`:has(> [${marker}])`))))
            schedule();
    });
    const timer = setInterval(() => { if (!enabled())
        cleanup(); }, 1000);
    function enabled() {
        try {
            return !!chrome.runtime.id && !!chrome.runtime.getManifest();
        }
        catch {
            return false;
        }
    }
    function cleanup() {
        stopped = true;
        observer.disconnect();
        clearInterval(timer);
        if (scheduled !== undefined)
            clearTimeout(scheduled);
        document.querySelectorAll(`[${marker}]`).forEach(node => node.remove());
        document.removeEventListener('visibilitychange', check);
        window.removeEventListener('resize', schedule);
    }
    function check() { if (!enabled())
        cleanup();
    else
        schedule(); }
    function schedule() {
        if (stopped || scheduled !== undefined)
            return;
        scheduled = setTimeout(() => { scheduled = undefined; scan(); }, 80);
    }
    function currentArticle(id, previous) {
        if (previous?.isConnected && postId(previous) === id)
            return previous;
        return postContainers(timelineRoot(document)).find(article => article.isConnected && postId(article) === id);
    }
    const accountKey = () => __xPostDom.accountKey(document);
    function showSpecialStatus(id, text) {
        specialStatus.set(id, text);
        const article = currentArticle(id);
        const row = article && Array.from(article.querySelectorAll(`[${marker}]`)).find(node => owns(article, node));
        const status = row?.querySelector('[role="status"]');
        if (status)
            status.textContent = text;
        schedule();
    }
    function refresh(button, article, id = postId(article) ?? '', account = accountKey()) {
        if (control(article, 'bookmark'))
            confirmedBookmarks.delete(article);
        const cached = confirmedBookmarks.get(article);
        const confirmed = cached?.id === id && cached.account === account;
        const active = !!control(article, 'unlike') && (!!control(article, 'removeBookmark') || confirmed) && !folderConfigured;
        const pressed = String(active);
        if (button.getAttribute('aria-pressed') !== pressed)
            button.setAttribute('aria-pressed', pressed);
        const text = busy.has(id) ? '設定中...' : active ? '特別保存済み' : '特別保存';
        if (button.textContent !== text)
            button.textContent = text;
        button.disabled = busy.has(id);
    }
    const unavailable = (label) => new Error(`${label}の操作ボタンを確認できません。`);
    const unconfirmed = (label) => new Error(`${label}の反映を確認できません。状態を確認して再試行してください。`);
    const delay = () => new Promise(resolve => setTimeout(resolve, 100));
    function clickable(node) {
        return !!node && node.getAttribute('aria-disabled') !== 'true' && !node.disabled;
    }
    function requireArticle(id, article, account) {
        const live = currentArticle(id, article);
        if (!enabled() || !live || accountKey() !== account)
            throw new Error('投稿・アカウントが変わりました。再度お試しください。');
        return live;
    }
    const openMenus = () => Array.from(document.querySelectorAll('[role="menu"]')).filter(menu => !menu.closest('[hidden], [aria-hidden="true"], [inert]'));
    const bookmarkMenuActions = new Map([
        ['Bookmark', 'add'], ['Add to Bookmarks', 'add'], ['ブックマーク', 'add'], ['ブックマークに追加', 'add'],
        ['Remove Bookmark', 'saved'], ['Remove from Bookmarks', 'saved'], ['ブックマークから削除', 'saved'], ['ブックマークを削除', 'saved'],
    ]);
    const menuAction = (item) => bookmarkMenuActions.get((item.innerText ?? item.textContent ?? '').trim());
    async function withShareMenu(article, id, account, interrupted, act) {
        const share = control(article, 'share');
        if (!clickable(share))
            throw unavailable('ブックマーク・共有');
        const previous = new Set(document.querySelectorAll('[role="menu"]'));
        if (openMenus().length)
            throw new Error('開いているメニューを閉じてから再試行してください。');
        let opened;
        try {
            share.click();
            // React can commit the menu after the click handler returns. An
            // unlinked popup that appears later cannot safely be attributed to it.
            await Promise.resolve();
            for (let attempt = 0; attempt < 15; attempt++) {
                if (interrupted() || requireArticle(id, article, account) !== article || control(article, 'share') !== share)
                    break;
                const menus = openMenus();
                const menuId = share.getAttribute('aria-controls');
                if (menus.length > 1 || opened && menus[0] !== opened)
                    break;
                const menu = menus[0];
                const linked = menuId ? menu?.id === menuId : share.getAttribute('aria-expanded') === 'true';
                if (menu && !previous.has(menu) && (linked || !menuId && (attempt === 0 || opened === menu))) {
                    opened = menu;
                    const items = Array.from(menu.querySelectorAll('[role="menuitem"]'))
                        .filter(item => item.closest('[role="menu"]') === menu
                        && menuAction(item));
                    if (items.length === 1 && clickable(items[0])) {
                        const [item] = items;
                        act(item, menuAction(item));
                        return;
                    }
                }
                await delay();
            }
            throw new Error('この投稿の共有メニューでブックマーク操作を確認できません。');
        }
        finally {
            if (!interrupted() && opened && openMenus().includes(opened) && currentArticle(id, article) === article && accountKey() === account) {
                opened.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
            }
        }
    }
    async function bookmarkFromShare(article, id, account) {
        if (sharing)
            throw new Error('別の投稿の共有メニューを確認しています。完了後に再試行してください。');
        sharing = true;
        let interrupted = false;
        const interrupt = (event) => { if (event.isTrusted)
            interrupted = true; };
        const events = ['pointerdown', 'click', 'keydown'];
        for (const event of events)
            document.addEventListener(event, interrupt, true);
        try {
            let since;
            await withShareMenu(article, id, account, () => interrupted, (item, state) => {
                if (state === 'saved')
                    return;
                confirmedBookmarks.delete(article);
                since = Date.now();
                item.click();
            });
            if (since !== undefined) {
                for (let attempt = 0; attempt < 5; attempt++)
                    await delay();
                requireArticle(id, article, account);
                const response = await sendWithin({ type: 'CHECK_SPECIAL_SAVE_BOOKMARK', postId: id, since }, 10000, 'ブックマーク通信');
                const current = requireArticle(id, article, account);
                if (!response?.ok)
                    throw new Error(response?.error ?? 'Xのブックマーク通信を確認できません。');
                if (response.observed) {
                    confirmedBookmarks.set(current, { id, account });
                    return;
                }
                for (let attempt = 0; attempt < 25; attempt++) {
                    await delay();
                    const live = requireArticle(id, article, account);
                    if (control(live, 'removeBookmark'))
                        return;
                    if (interrupted)
                        throw unconfirmed('ブックマーク');
                    if (control(live, 'bookmark') || openMenus().length)
                        continue;
                    await withShareMenu(live, id, account, () => interrupted, (_item, state) => {
                        if (state !== 'saved')
                            throw unconfirmed('ブックマーク');
                    });
                    confirmedBookmarks.set(live, { id, account });
                    return;
                }
                throw unconfirmed('ブックマーク');
            }
            confirmedBookmarks.set(article, { id, account });
        }
        finally {
            for (const event of events)
                document.removeEventListener(event, interrupt, true);
            sharing = false;
        }
    }
    async function activateControl(article, id, off, on, label, account) {
        const live = requireArticle(id, article, account);
        if (control(live, on))
            return;
        const target = control(live, off);
        if (!target && off === 'bookmark') {
            return bookmarkFromShare(live, id, account);
        }
        if (!clickable(target))
            throw unavailable(label);
        target.click();
        for (let attempt = 0; attempt < 25; attempt++) {
            await delay();
            if (!enabled() || accountKey() !== account)
                throw new Error('アカウントが変わりました。再度お試しください。');
            const updated = currentArticle(id, article);
            if (updated && control(updated, on))
                return;
        }
        throw unconfirmed(label);
    }
    async function sendWithin(message, duration, label) {
        let timer;
        try {
            return await Promise.race([
                chrome.runtime.sendMessage(message),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${label}の応答が時間切れになりました。Xで状態を確認してください。`)), duration);
                }),
            ]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    async function save(button, status, article, id) {
        if (!enabled()) {
            cleanup();
            return;
        }
        if (postId(article) !== id || busy.has(id)) {
            schedule();
            return;
        }
        const account = accountKey();
        busy.add(id);
        refresh(button, article);
        showSpecialStatus(id, 'いいね・ブックマークを設定しています...');
        try {
            await folderReady;
            const errors = [];
            let liked = false;
            let bookmarked = false;
            for (const [off, on, label] of [['like', 'unlike', 'いいね'], ['bookmark', 'removeBookmark', 'ブックマーク']]) {
                try {
                    await activateControl(article, id, off, on, label, account);
                    if (off === 'like')
                        liked = true;
                    else
                        bookmarked = true;
                }
                catch (error) {
                    errors.push(error instanceof Error ? error.message : String(error));
                }
            }
            let folderName;
            if (folderConfigured && bookmarked) {
                try {
                    if (!enabled() || accountKey() !== account)
                        throw new Error('アカウントが変わりました。再度お試しください。');
                    showSpecialStatus(id, '指定フォルダへ登録しています...');
                    const response = await sendWithin({ type: 'SPECIAL_SAVE_FOLDER', postId: id }, 65000, 'フォルダ登録');
                    if (accountKey() !== account)
                        throw new Error('アカウントが変わりました。Xで保存状態を確認してください。');
                    if (!response?.ok)
                        throw new Error(response?.error ?? 'フォルダ登録の応答を確認できません。');
                    folderName = response.folder?.name;
                    if (!response.configured)
                        errors.push('このログインにはフォルダ登録先が設定されていません。通常のブックマークのみ保存しました。');
                }
                catch (error) {
                    errors.push(`フォルダ登録: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            if (errors.length && liked && bookmarked)
                errors.unshift('いいね・通常のブックマーク済み。フォルダ登録は未完了です。');
            showSpecialStatus(id, errors.length ? errors.join(' ') : folderName ? `いいね・ブックマーク済み / フォルダ「${folderName}」に登録済み` : 'いいね・ブックマーク済み');
        }
        catch (error) {
            if (!enabled()) {
                cleanup();
                return;
            }
            showSpecialStatus(id, error instanceof Error ? error.message : String(error));
        }
        finally {
            busy.delete(id);
            refresh(button, article);
            schedule();
        }
    }
    async function localSave(button, status, article, id) {
        if (!enabled()) {
            cleanup();
            return;
        }
        if (!article.isConnected || postId(article) !== id || localBusy.has(article))
            return;
        localBusy.add(article);
        button.disabled = true;
        button.textContent = '保存中...';
        status.textContent = '画像・動画を取得しています...';
        try {
            let response = await chrome.runtime.sendMessage({ type: 'LOCAL_SAVE_POST', postId: id });
            if (!response?.ok)
                throw new Error(response?.error ?? '応答がありません。');
            const jobId = response.job?.id;
            while (true) {
                if (!enabled()) {
                    cleanup();
                    return;
                }
                if (!article.isConnected || postId(article) !== id)
                    return;
                if (response.unavailable || !response.job || response.job.id !== jobId)
                    throw new Error('保存処理が切り替わりました。サイドパネルで状態を確認してください。');
                const stats = response.stats;
                button.textContent = response.queued ? '保存予約済み' : '保存中...';
                status.textContent = response.queued ? '予約済み。順番に保存します。' : `保存完了: ${stats.success} / 保存済み: ${stats.skipped} / 失敗: ${stats.failed}`;
                if (!response.busy && response.job.status !== 'running') {
                    if (response.job.status !== 'done')
                        status.textContent += ` / 要確認: ${[response.job.endedBy, ...(response.job.issues ?? []), ...(response.failures ?? [])].filter(Boolean).join(' ')}`;
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 500));
                if (!enabled()) {
                    cleanup();
                    return;
                }
                if (!article.isConnected || postId(article) !== id)
                    return;
                response = await chrome.runtime.sendMessage({ type: 'GET_LOCAL_SAVE_STATUS', postId: id, jobId });
                if (!response?.ok)
                    throw new Error(response?.error ?? '応答がありません。');
            }
        }
        catch (error) {
            if (!enabled()) {
                cleanup();
                return;
            }
            if (article.isConnected && postId(article) === id)
                status.textContent = `保存エラー: ${error instanceof Error ? error.message : String(error)}`;
        }
        finally {
            localBusy.delete(article);
            button.disabled = false;
            button.textContent = 'ローカル保存';
        }
    }
    function scan() {
        if (!enabled()) {
            cleanup();
            return;
        }
        const root = timelineRoot(document);
        if (!root)
            return;
        const account = accountKey();
        const placedRows = [];
        for (const article of postContainers(root)) {
            const id = postId(article);
            const group = actionBar(article);
            const existing = Array.from(article.querySelectorAll(`[${marker}]`)).find(node => owns(article, node));
            if (id && existing?.getAttribute(marker) === id) {
                if (group && group.nextElementSibling !== existing)
                    group.after(existing);
                if (!group && existing.parentElement !== article)
                    article.append(existing);
                placedRows.push(existing);
                const status = existing.querySelector('[role="status"]');
                const text = specialStatus.get(id);
                if (status && text !== undefined && status.textContent !== text)
                    status.textContent = text;
                refresh(existing.querySelector('button'), article, id, account);
                continue;
            }
            existing?.remove();
            if (!id)
                continue;
            const row = document.createElement('div');
            row.setAttribute(marker, id);
            row.style.cssText = 'display:flex;flex-direction:column;align-items:flex-start;gap:4px;box-sizing:border-box;width:100%;min-width:0;grid-column:1 / -1;white-space:normal;overflow-wrap:anywhere;font:inherit;color:inherit;';
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = '特別保存';
            button.setAttribute('aria-label', 'この投稿にいいねとブックマークを付ける');
            button.style.cssText = 'border:1px solid currentColor;border-radius:16px;background:transparent;color:inherit;padding:4px min(12px, 5%);box-sizing:border-box;max-width:100%;white-space:normal;overflow-wrap:anywhere;font:inherit;font-size:13px;cursor:pointer;';
            const status = document.createElement('span');
            status.setAttribute('role', 'status');
            status.setAttribute('aria-live', 'polite');
            status.style.cssText = 'font-size:12px;overflow-wrap:anywhere;';
            status.textContent = specialStatus.get(id) ?? '';
            row.append(button, status);
            const localButton = document.createElement('button');
            localButton.type = 'button';
            localButton.textContent = 'ローカル保存';
            localButton.setAttribute('aria-label', 'この投稿の画像と動画をローカルに保存する');
            localButton.style.cssText = button.style.cssText;
            const localStatus = document.createElement('span');
            localStatus.setAttribute('role', 'status');
            localStatus.setAttribute('aria-live', 'polite');
            localStatus.style.cssText = status.style.cssText;
            row.append(localButton, localStatus);
            row.addEventListener('click', event => event.stopPropagation());
            button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); if (!button.disabled)
                void save(button, status, article, id); });
            localButton.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); if (!localButton.disabled)
                void localSave(localButton, localStatus, article, id); });
            if (group)
                group.after(row);
            else
                article.append(row);
            refresh(button, article, id, account);
            placedRows.push(row);
        }
        // Read computed styles together before changing which parents wrap.
        const horizontalRows = new Set(placedRows.filter(row => {
            const { display, flexDirection } = getComputedStyle(row.parentElement);
            return (display === 'flex' || display === 'inline-flex') && flexDirection.startsWith('row');
        }));
        for (const row of placedRows)
            row.toggleAttribute(wrapMarker, horizontalRows.has(row));
    }
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-testid', 'class', 'style', 'href', 'aria-pressed', 'aria-label'] });
    document.addEventListener('visibilitychange', check);
    window.addEventListener('resize', schedule);
    scan();
})();
