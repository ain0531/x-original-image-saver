"use strict";
(() => {
    if (globalThis.__xPostDom)
        return;
    const post = 'article, [role="article"], [data-testid="tweet"]';
    const labels = {
        like: ['Like', 'いいね'],
        unlike: ['Unlike', 'いいねを取り消す'],
        bookmark: ['Bookmark', 'Add to Bookmarks', 'ブックマーク', 'ブックマークに追加'],
        removeBookmark: ['Remove Bookmark', 'Remove from Bookmarks', 'ブックマークから削除', 'ブックマークを削除'],
        share: ['Share', 'Share post', '共有', 'ポストを共有'],
    };
    const boundary = post + ', blockquote, [data-testid="quoteTweet"], [data-testid="card.wrapper"], [data-testid="tweetText"], [role="link"]';
    const owns = (container, node) => {
        const owner = node.closest(boundary);
        if (owner === container)
            return true;
        // x-web places the original post content and controls in a presentational
        // article directly under the actual feed article.
        return owner?.tagName === 'ARTICLE' && owner.parentElement === container &&
            owner.getAttribute('role') === 'none' && owner.getAttribute('data-testid') === null && owner.getAttribute('data-href') === null &&
            container.getAttribute('role') === 'article' && /^\/[A-Za-z0-9_]{1,15}\/status\/\d+$/.test(statusPath(container.getAttribute('data-href') ?? '') ?? '');
    };
    const timelineRoot = (doc) => doc.querySelector('[data-testid="primaryColumn"]') ?? doc.querySelector('main') ?? doc.body;
    const selectedTabLabel = (root) => {
        const selected = root?.querySelector('[role="tab"][aria-selected="true"]');
        // x-web uses an invisible copy of the label to size the tab.
        return (selected?.innerText ?? selected?.textContent ?? '').trim();
    };
    const postContainers = (root) => Array.from(root?.querySelectorAll(post) ?? []).filter(node => !node.parentElement?.closest(boundary));
    const statusPath = (href) => {
        try {
            const url = new URL(href, location.href);
            if (url.username || url.password || !['https://x.com', 'https://twitter.com'].includes(url.origin))
                return;
            return url.pathname;
        }
        catch {
            return;
        }
    };
    const postId = (container) => {
        const links = Array.from(container.querySelectorAll('a[href]')).filter(link => owns(container, link));
        const paths = new Map(links.map(link => [link, statusPath(link.href) ?? '']));
        const analytics = new Set([...paths].flatMap(([link, path]) => {
            if (!/^\/[A-Za-z0-9_]{1,15}\/status\/\d+\/analytics$/.test(path))
                return [];
            const group = link.closest('[role="group"]');
            return group && owns(container, group) ? [path.slice(0, -'/analytics'.length).toLowerCase()] : [];
        }));
        const ids = new Set();
        // x-web puts the outer post permalink on the feed article itself.
        const href = container.getAttribute?.('role') === 'article' ? container.getAttribute('data-href') : null;
        const ownId = href && /^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)$/.exec(statusPath(href) ?? '')?.[1];
        if (ownId)
            ids.add(ownId);
        const detailId = /^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/(\d+)\/?$/.exec(statusPath(location.href) ?? '')?.[1];
        for (const link of links) {
            const timed = !!link.querySelector('time');
            const header = link.closest('header, [data-testid="User-Name"]');
            const path = paths.get(link);
            const timestamp = /^(?:\d+\s*(?:[smhd]|秒|分|時間|日)(?:前)?|(?:\d{4}年)?\d{1,2}月\d{1,2}日|\d{1,2}:\d{2})$/i.test(link.textContent?.trim() ?? '') &&
                !link.querySelector('img, video, blockquote, [role="link"]');
            // A bare status URL can be the only link in an embedded card. Require
            // either the article's author header or a standalone timestamp link.
            const author = /^\/([A-Za-z0-9_]{1,15})\/status\/\d+$/.exec(path)?.[1];
            const standaloneTime = !!author && timestamp && link.parentElement === container &&
                links.some(candidate => candidate.parentElement === container && paths.get(candidate)?.toLowerCase() === '/' + author.toLowerCase());
            const id = (timed ? /^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/(\d+)\/?$/ : /^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)$/).exec(path)?.[1];
            if (!id)
                continue;
            const verifiedByActions = timestamp && analytics.has(path.toLowerCase());
            // x-web detail shows the date in a span and the view count in the
            // same metadata row. Require both links to match the detail URL.
            const metadata = id === detailId ? link.parentElement?.parentElement : undefined;
            const verifiedDetail = !!metadata && metadata !== container && /\b\d{1,2}:\d{2}\b/.test(link.textContent ?? '') &&
                Array.from(metadata.querySelectorAll('a[href]')).some(link => paths.get(link)?.toLowerCase() === path.toLowerCase() + '/analytics');
            if (timed || (header?.parentElement === container && owns(container, header)) || standaloneTime || verifiedByActions || verifiedDetail)
                ids.add(id);
        }
        return ids.size === 1 ? ids.values().next().value : undefined;
    };
    const actionBar = (container) => {
        const groups = Array.from(container.querySelectorAll('[role="group"]')).filter(group => owns(container, group)).reverse();
        return groups.find(group => Array.from(group.querySelectorAll('[data-testid="reply"], [data-testid="like"], [data-testid="unlike"]')).some(node => owns(container, node)))
            ?? groups.find(group => Array.from(group.querySelectorAll('button, [role="button"]')).filter(node => owns(container, node)).length >= 3);
    };
    const control = (container, kind) => {
        const legacy = Array.from(container.querySelectorAll(`[data-testid="${kind}"]`)).find(node => owns(container, node));
        if (legacy || !labels[kind])
            return legacy;
        const candidates = Array.from(container.querySelectorAll('button, [role="button"]')).filter(node => {
            if (!owns(container, node))
                return false;
            const label = node.getAttribute('aria-label')?.trim() ?? '';
            const pressed = node.getAttribute('aria-pressed');
            if (labels[kind].includes(label))
                return !['like', 'bookmark'].includes(kind) || pressed !== 'true';
            if (kind === 'like' && pressed !== 'true' && /^[\d,]+件のいいね。いいねする$/.test(label))
                return true;
            if (kind === 'unlike' && pressed === 'true' && /^[\d,]+件のいいね$/.test(label))
                return true;
            if (kind === 'bookmark' && pressed === 'false' && /^[\d,]+\s*件のブックマーク。ブックマーク$/.test(label))
                return true;
            if (kind === 'removeBookmark' && pressed === 'true' && /^[\d,]+\s*件のブックマーク。ブックマークに追加済み$/.test(label))
                return true;
            return pressed === 'true' && ((kind === 'unlike' && labels.like.includes(label)) || (kind === 'removeBookmark' && labels.bookmark.includes(label)));
        });
        return candidates.length === 1 ? candidates[0] : undefined;
    };
    const accountLabel = (doc) => doc.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]')?.textContent ?? '';
    const accountCookieId = (doc) => {
        const ids = new Set();
        for (const item of (doc.cookie ?? '').split(';')) {
            const cookie = item.trim();
            if (!cookie.startsWith('twid='))
                continue;
            try {
                const match = /^(?:"u=(\d+)"|u=(\d+))$/.exec(decodeURIComponent(cookie.slice(5)));
                if (match)
                    ids.add(match[1] ?? match[2]);
                else
                    return '';
            }
            catch {
                return '';
            }
        }
        return ids.size === 1 ? ids.values().next().value : '';
    };
    const accountKey = (doc) => {
        const id = accountCookieId(doc);
        return id ? 'twid:' + id : accountLabel(doc).trim();
    };
    globalThis.__xPostDom = { timelineRoot, selectedTabLabel, postContainers, postId, actionBar, control, accountKey, accountCookieId, owns };
})();
