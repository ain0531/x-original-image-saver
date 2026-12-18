import { SaveJobs, PostSaveQueue } from './jobs.js';
import { errorText, isXPage } from './media.js';
import { ReadPosts } from './read-posts.js';
import { BookmarkFolders } from './bookmark-folders.js';
import { MediaSearch } from './media-search.js';
import { captureXSourceBatch } from './x-source-batch.js';
const saves = new SaveJobs();
const mediaSearch = new MediaSearch();
const localSaves = new PostSaveQueue();
const readPosts = new ReadPosts();
const bookmarkFolders = new BookmarkFolders();
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);
async function broadcastToXTabs(message, exceptTabId) {
    const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
    await Promise.all(tabs.filter(tab => tab.id !== undefined && tab.id !== exceptTabId)
        .map(tab => chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => { })));
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const trustedPost = sender.id === chrome.runtime.id && sender.frameId === 0 && Number.isInteger(sender.tab?.id) && isXPage(sender.url ?? '') && isXPage(sender.tab?.url ?? '');
    const trustedPanel = sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('sidepanel.html');
    const trustedOptions = sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('options.html');
    if (message?.type === 'CHECK_SPECIAL_SAVE_BOOKMARK') {
        if (!trustedPost || typeof message.postId !== 'string' || !/^\d+$/.test(message.postId)
            || !Number.isSafeInteger(message.since) || message.since > Date.now() || Date.now() - message.since > 30000) {
            sendResponse({ ok: false, error: 'この投稿のブックマーク通信を確認できません。' });
            return false;
        }
        void chrome.scripting.executeScript({
            target: { tabId: sender.tab.id }, world: 'MAIN',
            func: async (id, since) => {
                const confirm = window.__xOriginalBookmarkConfirmation;
                return typeof confirm === 'function' ? confirm(id, since) : { ok: true, observed: false };
            }, args: [message.postId, message.since],
        }).then(results => sendResponse(results[0]?.result), error => sendResponse({ ok: false, error: errorText(error) }));
        return true;
    }
    if (['LIST_BOOKMARK_FOLDERS', 'SET_BOOKMARK_FOLDER', 'CLEAR_BOOKMARK_FOLDERS', 'SPECIAL_SAVE_FOLDER'].includes(message?.type)) {
        const post = message.type === 'SPECIAL_SAVE_FOLDER';
        const allowed = post ? trustedPost && typeof message.postId === 'string' && /^\d+$/.test(message.postId)
            : trustedOptions && (message.type === 'CLEAR_BOOKMARK_FOLDERS' || Number.isInteger(message.tabId) && message.tabId >= 0 && (message.type !== 'SET_BOOKMARK_FOLDER' || typeof message.account === 'string' && typeof message.folderId === 'string' && /^(?:\d+)?$/.test(message.folderId)));
        if (!allowed) {
            sendResponse({ ok: false, error: 'この画面からの要求は受け付けられません。' });
            return false;
        }
        const operation = message.type === 'CLEAR_BOOKMARK_FOLDERS' ? bookmarkFolders.clear()
            : post ? bookmarkFolders.add(sender.tab.id, message.postId)
                : message.type === 'LIST_BOOKMARK_FOLDERS' ? bookmarkFolders.list(message.tabId)
                    : bookmarkFolders.select(message.tabId, message.account, message.folderId);
        void operation.then(result => sendResponse({ ok: true, ...result }), error => sendResponse({ ok: false, error: errorText(error) }));
        return true;
    }
    if (['GET_UNREAD_FILTER', 'SET_UNREAD_FILTER', 'MARK_POSTS_READ'].includes(message?.type)) {
        const allowed = message.type === 'SET_UNREAD_FILTER' ? trustedPanel && typeof message.enabled === 'boolean'
            : message.type === 'GET_UNREAD_FILTER' ? trustedPanel || trustedPost
                : trustedPost && Array.isArray(message.postIds) && message.postIds.length <= 1000 && message.postIds.every((id) => typeof id === 'string' && /^\d+$/.test(id));
        if (!allowed) {
            sendResponse({ ok: false, error: 'この画面からの要求は受け付けられません。' });
            return false;
        }
        const operation = (async () => {
            if (message.type === 'GET_UNREAD_FILTER')
                return readPosts.state();
            if (message.type === 'SET_UNREAD_FILTER') {
                const { enabled } = await readPosts.setEnabled(message.enabled);
                await broadcastToXTabs({ type: 'UNREAD_FILTER_STATE', enabled });
                return { enabled };
            }
            const added = await readPosts.mark(message.postIds);
            if (added.length)
                await broadcastToXTabs({ type: 'UNREAD_FILTER_READ', postIds: added }, sender.tab.id);
            return { added: added.length };
        })();
        void operation.then(result => sendResponse({ ok: true, ...result }), error => sendResponse({ ok: false, error: errorText(error) }));
        return true;
    }
    if (['LOCAL_SAVE_POST', 'GET_LOCAL_SAVE_STATUS'].includes(message?.type)) {
        if (!trustedPost || typeof message.postId !== 'string' || !/^\d+$/.test(message.postId)) {
            sendResponse({ ok: false, error: 'この投稿からの保存要求は受け付けられません。' });
            return false;
        }
        const operation = message.type === 'LOCAL_SAVE_POST'
            ? localSaves.accept(sender.tab.id, message.postId)
            : localSaves.status(sender.tab.id, message.postId, message.jobId);
        void operation.then(result => sendResponse({ ok: true, ...result }), error => sendResponse({ ok: false, error: errorText(error) }));
        return true;
    }
    if (['START_MEDIA_SEARCH', 'STOP_MEDIA_SEARCH', 'GET_MEDIA_SEARCH_STATUS', 'OPEN_MEDIA_SEARCH_RESULT'].includes(message?.type)) {
        const allowed = trustedPanel && (message.type !== 'START_MEDIA_SEARCH' || Number.isInteger(message.tabId) && message.tabId >= 0 && typeof message.query === 'string' && message.query.length <= 2000);
        if (!allowed) {
            sendResponse({ ok: false, error: 'この画面からの要求は受け付けられません。' });
            return false;
        }
        const operation = (async () => {
            if (message.type === 'GET_MEDIA_SEARCH_STATUS')
                return mediaSearch.status();
            if (message.type === 'START_MEDIA_SEARCH') {
                // Both read the same bookmark session; one reader at a time keeps their first pages apart.
                const save = await saves.status();
                if (save.job?.status === 'running' || save.busy && save.job?.source === 'direct' && !save.job.sourceDone)
                    throw new Error('保存処理中は検索できません。保存の完了または一時停止を待ってから検索してください。');
            }
            return mediaSearch.command(message);
        })();
        void operation.then(result => sendResponse({ ok: true, ...result }), error => sendResponse({ ok: false, error: errorText(error) }));
        return true;
    }
    const types = ['SAVE_ALL_VISIBLE_IMAGES', 'SAVE_ACCOUNT_MEDIA', 'SAVE_CURRENT_TWEET_IMAGES', 'CLEAR_SAVED_HISTORY', 'GET_SAVE_STATUS', 'PAUSE_SAVE', 'RESUME_SAVE', 'CAPTURE_X_SOURCE_BATCH'];
    if (!types.includes(message?.type))
        return false;
    if (!trustedPanel) {
        sendResponse({ ok: false, error: 'この画面からの要求は受け付けられません。' });
        return false;
    }
    const operation = (async () => {
        if (message.type === 'CAPTURE_X_SOURCE_BATCH') {
            const save = await saves.status();
            if (save.job?.status === 'running' || save.busy || mediaSearch.searching())
                throw new Error('保存・検索の完了を待ってから取得してください。');
            return captureXSourceBatch();
        }
        if (message.type === 'GET_SAVE_STATUS')
            return { ...await saves.status(), localQueue: await localSaves.summary() };
        if (message.type === 'CLEAR_SAVED_HISTORY' && (await localSaves.summary()).pending)
            throw new Error('ローカル保存の予約が完了してから履歴を消去してください。');
        if (['SAVE_ALL_VISIBLE_IMAGES', 'SAVE_ACCOUNT_MEDIA', 'RESUME_SAVE'].includes(message.type) && mediaSearch.searching())
            throw new Error('ブックマーク検索中です。検索の完了または中止を待ってから保存してください。');
        return saves.command(message);
    })();
    void operation.then(result => sendResponse({ ok: true, ...result }), error => sendResponse({ ok: false, error: errorText(error) }));
    return true;
});
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'image-save-recovery') {
    saves.kick();
    localSaves.kick();
} });
void chrome.alarms.create('image-save-recovery', { periodInMinutes: 1 });
saves.kick();
localSaves.kick();
