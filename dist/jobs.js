import { errorText, isMediaDownload, isXPage, mediaKey } from './media.js';
import { sharedHistory } from './history.js';
import { snapshot, network, domPage, assertBookmarkScope, likePost } from './sources.js';
import { directBookmarks } from './direct-bookmarks.js';
import { directAccountMedia, assertAccountMediaScope } from './direct-account-media.js';
import { DEFAULT_OPTIONS, getOptions, downloadFileName } from './preferences.js';
import { bookmarkJob, issueLock, legacyIssueAudit, observeIssues, recordIssueCoverage, reconcileIssueEvidence } from './issue-evidence.js';
const JOB_KEY = 'imageSaveJob';
const TASK_PREFIX = 'imageSaveTask:';
const CURSOR_REPEAT = '同じ取得位置が返されました。末尾とは判定せず停止しました。';
const BOOKMARK_PACE_MS = 1000;
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// Download changes wake the monitor at once; the timer remains the fallback
// for missed events and worker restarts.
const downloadWaiters = new Map();
chrome.downloads.onChanged?.addListener(delta => {
    const waiters = downloadWaiters.get(delta.id);
    if (!waiters)
        return;
    downloadWaiters.delete(delta.id);
    for (const wake of waiters)
        wake();
});
function downloadChange(id, ms) {
    let wake;
    const wait = new Promise(resolve => { wake = resolve; });
    const timer = setTimeout(() => wake(), ms);
    const waiters = downloadWaiters.get(id) ?? new Set();
    waiters.add(wake);
    downloadWaiters.set(id, waiters);
    const cancel = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        if (!waiters.size && downloadWaiters.get(id) === waiters)
            downloadWaiters.delete(id);
    };
    void wait.then(cancel);
    return { wait, cancel };
}
// Match only explicit user cancellation, never shutdown, timeout or network errors.
function userCanceled(message) {
    return typeof message === 'string' && /^(?:Error:\s*)*(USER_CANCELED|User cancel(?:ed|led))\.?$/i.test(message.trim());
}
export function settings(raw) {
    const positive = (n, fallback, max) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
    return { scrollRatio: positive(raw?.scrollRatio, .8, 1), waitMsPerRound: positive(raw?.waitMsPerRound, 700, 10000), stableRoundsNeeded: Math.floor(positive(raw?.stableRoundsNeeded, 3, 100)), maxRounds: Math.floor(positive(raw?.maxRounds, 20, 1000)), maxElapsedMs: positive(raw?.maxElapsedMs, 30000, 300000) };
}
export class SaveJobs {
    constructor(jobKey = JOB_KEY, taskPrefix = TASK_PREFIX) {
        this.jobKey = jobKey;
        this.taskPrefix = taskPrefix;
        this.history = sharedHistory;
        this.tasks = new Map();
        this.checkpoints = [];
        // A wake-up kick with no running job settles at once; only a started run makes the worker busy.
        this.started = false;
        this.writes = Promise.resolve();
        this.control = Promise.resolve();
        // Wakes idle workers when tasks are added or finished, instead of waiting a full poll.
        this.wakers = new Set();
    }
    signal() { const wakers = [...this.wakers]; this.wakers.clear(); for (const wake of wakers)
        wake(); }
    nap(ms) {
        return new Promise(resolve => {
            const wake = () => { clearTimeout(timer); this.wakers.delete(wake); resolve(); };
            const timer = setTimeout(wake, ms);
            this.wakers.add(wake);
        });
    }
    async init() {
        if (!this.initialized)
            this.initialized = (async () => {
                this.job = (await chrome.storage.local.get(this.jobKey))[this.jobKey];
                const taskPrefix = this.job ? this.taskPrefix + this.job.id + ':' : '';
                const pagePrefix = this.job ? this.jobKey + ':page:' + this.job.id + ':' : '';
                const stored = !this.job ? {} : chrome.storage.local.getKeys
                    ? await chrome.storage.local.get((await chrome.storage.local.getKeys()).filter(key => key.startsWith(taskPrefix) || key.startsWith(pagePrefix)))
                    : await chrome.storage.local.get(null);
                if (this.job)
                    for (const [key, task] of Object.entries(stored))
                        if (key.startsWith(this.taskPrefix + this.job.id + ':'))
                            this.tasks.set(mediaKey(task.media), task);
                if (this.job?.coverage) {
                    let previousCursor;
                    const observedCursors = new Set();
                    for (let round = 1; round <= this.job.rounds; round++) {
                        const row = stored[this.checkpointKey(round)];
                        if (!row || !Array.isArray(row.postIds) || row.previousCursor !== previousCursor ||
                            (!row.cursor ? round < this.job.rounds : observedCursors.has(row.cursor)))
                            break;
                        if (row.cursor)
                            observedCursors.add(row.cursor);
                        this.checkpoints.push(row);
                        previousCursor = row.cursor;
                    }
                    const intact = this.checkpoints.length === this.job.rounds && previousCursor === this.job.cursor &&
                        (!!this.job.cursor || this.job.rounds === 0 || this.job.timelineEnded === true);
                    if (!intact)
                        this.job.coverage.chainIntact = false;
                    this.job.recoverableCursorRepeat = intact && (this.job.recoverableCursorRepeat || this.job.endedBy === CURSOR_REPEAT);
                }
                // Release cancellations left as failures by older versions without touching saved history.
                if (this.job?.source === 'current') {
                    let changed = false;
                    for (const task of this.tasks.values())
                        if (task.state === 'failed' && userCanceled(task.error)) {
                            task.state = 'canceled';
                            task.error = undefined;
                            task.downloadId = undefined;
                            await this.taskWrite(task);
                            changed = true;
                        }
                    if (changed && this.job.sourceDone && !this.job.issues.length && [...this.tasks.values()].every(task => ['saved', 'skipped', 'canceled'].includes(task.state))) {
                        this.job.status = 'done';
                        await this.persist();
                    }
                }
            })().catch(error => { this.initialized = undefined; throw error; });
        await this.initialized;
    }
    persist(extra = {}) {
        const job = structuredClone(this.job);
        const write = this.writes.then(() => chrome.storage.local.set({ ...extra, [this.jobKey]: job }));
        this.writes = write.catch(() => { });
        return write;
    }
    key(id) { return this.taskPrefix + this.job.id + ':' + id; }
    checkpointKey(round) { return `${this.jobKey}:page:${this.job.id}:${round}`; }
    storageKeys() {
        return [this.jobKey, ...[...this.tasks.keys()].map(id => this.key(id)), ...this.checkpoints.map((_, i) => this.checkpointKey(i + 1))];
    }
    async finish() { this.kick(); await this.running; return this.status(); }
    // Queue snapshots are captured at acceptance, so transfers never need the article again.
    async captured(id, tabId, postId, snap, preferences) {
        await this.init();
        if (this.job) {
            // Keep existing download IDs when recovering a local save from an older version.
            if (this.job.saveAs !== false) {
                this.job.saveAs = false;
                await this.persist();
            }
            return;
        }
        this.job = { id, tabId, postId, url: snap.pageUrl, scope: snap.scope, documentId: snap.documentId, source: 'current', status: 'running', rounds: 0, sourceDone: true, endedBy: 'current-post', issues: [], skip: true, settings: settings({}), stable: 0, folder: preferences.folder, fileName: preferences.fileName, saveAs: false };
        await this.enqueue(domPage(snap));
    }
    async taskWrite(task) { await chrome.storage.local.set({ [this.key(mediaKey(task.media))]: task }); }
    async status() {
        const result = this.control.then(async () => {
            await this.init();
            if (this.running && !this.started && this.job?.status !== 'running')
                await this.running;
            if (!this.running)
                await this.reconcile().catch(() => { });
            return this.readStatus();
        });
        this.control = result.catch(() => { });
        return result;
    }
    async reconcile() {
        const activeJob = this.job;
        if (!bookmarkJob(activeJob) || (!activeJob.issues.length && !activeJob.resolvedSummary?.count && !activeJob.notListed?.length))
            return;
        await issueLock(activeJob.scope, async () => {
            const job = (await chrome.storage.local.get(this.jobKey))[this.jobKey];
            if (!bookmarkJob(job) || job.id !== activeJob.id || job.scope !== activeJob.scope)
                return;
            const legacy = this.jobKey === JOB_KEY ? await legacyIssueAudit(job) : undefined;
            const key = 'imageSaveResolvedLog:' + job.id;
            const previous = ((await chrome.storage.local.get(key))[key] ?? []);
            const { next, audit } = await reconcileIssueEvidence(legacy?.next ?? job, this.tasks, previous);
            const syncIssues = () => {
                activeJob.issues = next.issues;
                activeJob.issueSeenAt = next.issueSeenAt;
                activeJob.filesPending = next.filesPending;
                activeJob.notListed = next.notListed;
                activeJob.resolvedNotes = next.resolvedNotes;
                activeJob.resolvedSummary = next.resolvedSummary;
            };
            if (legacy)
                audit.unshift(...legacy.audit);
            if (!legacy && !audit.length && next.filesPending === job.filesPending && next.issues.length === job.issues.length) {
                syncIssues();
                return;
            }
            const resolved = audit.filter(row => row.kind === 'entry' || row.kind === 'quote');
            const last = resolved[resolved.length - 1];
            if (resolved.length)
                next.resolvedSummary = { count: (job.resolvedSummary?.count ?? 0) + resolved.length,
                    jobId: last.jobId, evidenceAt: last.evidenceAt };
            await chrome.storage.local.set({ [this.jobKey]: next, [key]: [...previous, ...audit],
                ...(legacy ? { [legacy.marker]: { removed: legacy.audit.filter(row => row.kind === 'entry' || row.kind === 'quote').length,
                        moved: legacy.audit.filter(row => row.kind === 'note' || row.kind === 'not-listed').length } } : {}) });
            syncIssues();
        });
    }
    async readStatus() {
        await this.init();
        const stats = { total: this.tasks.size, success: 0, skipped: 0, canceled: 0, failed: 0, pending: 0 };
        const failures = [];
        for (const task of this.tasks.values()) {
            if (task.state === 'saved')
                stats.success++;
            else if (task.state === 'skipped')
                stats.skipped++;
            else if (task.state === 'canceled')
                stats.canceled++;
            else if (task.state === 'failed') {
                stats.failed++;
                failures.push(`${task.media.mediaId}: ${task.error}`);
            }
            else
                stats.pending++;
        }
        return { job: this.job, stats, failures, busy: !!this.running };
    }
    // A single control queue covers multiple windows and prevents stale starts.
    command(message) {
        const result = this.control.then(() => this.perform(message));
        this.control = result.catch(() => { });
        return result;
    }
    async perform(message) {
        await this.init();
        if (this.running && !this.started)
            await this.running;
        if (!this.running)
            await this.reconcile().catch(() => { });
        if (message.type === 'PAUSE_SAVE') {
            if (this.job?.status === 'running') {
                this.job.status = 'paused';
                this.job.endedBy = 'user-paused';
                await this.persist();
            }
            return this.readStatus();
        }
        if (message.type === 'RESUME_SAVE') {
            if (!this.job)
                throw new Error('再開できる処理がありません。');
            if (this.job.status === 'running' || this.running)
                throw new Error('処理中です。停止処理が完了してから再開してください。');
            const paginated = ['network', 'direct', 'account'].includes(this.job.source);
            const timelineEnded = this.job.timelineEnded === true || this.job.endedBy === 'timeline-end';
            if (paginated && !timelineEnded && this.job.rounds > 0 && !this.job.cursor)
                throw new Error('続きの取得位置が保存されていません。先頭からの自動再取得を停止しました。「まとめて保存」で新しく開始してください。');
            if (this.job.retryAt && Date.now() < this.job.retryAt)
                throw new Error(this.job.endedBy);
            this.job.skip = true;
            if (this.job.source === 'direct')
                await directBookmarks.check(this.job.cookieStoreId, this.job.scope);
            else if (this.job.source === 'account')
                await directAccountMedia.check(this.job.cookieStoreId, this.job.scope);
            else {
                const tab = await chrome.tabs.get(this.job.tabId);
                if (tab.url !== this.job.url)
                    throw new Error('保存を開始したXのページを開いてください。');
                const snap = await snapshot(this.job.tabId, this.job.source === 'current', this.job.postId);
                if (this.job.source !== 'current')
                    assertBookmarkScope(snap.pageUrl, snap.scope);
                if (snap.scope !== this.job.scope)
                    throw new Error('ページ・選択タブ・アカウントが変わりました。元の対象に戻してください。');
            }
            if (message.retryFailed !== false) {
                for (const task of this.tasks.values())
                    if (task.state === 'failed') {
                        task.state = task.downloadId ? 'downloading' : 'pending';
                        task.error = undefined;
                        await this.taskWrite(task);
                    }
            }
            if (paginated)
                this.job.sourceDone = timelineEnded;
            this.job.retryAt = undefined;
            this.job.roundStart = this.job.rounds;
            this.job.status = 'running';
            this.job.endedBy = timelineEnded ? 'timeline-end' : '';
            await this.persist();
            this.kick();
            return this.readStatus();
        }
        if (message.type === 'CLEAR_SAVED_HISTORY') {
            if (this.running || this.job?.status === 'running')
                throw new Error('保存を停止してから履歴を消去してください。');
            return { removed: await this.history.clear() };
        }
        if (this.running || this.job?.status === 'running')
            throw new Error('保存処理中です。一時停止してから開始してください。');
        if (!Number.isInteger(message.tabId) || message.tabId < 0)
            throw new Error('無効なタブです。');
        const tab = await chrome.tabs.get(message.tabId);
        const current = message.type === 'SAVE_CURRENT_TWEET_IMAGES';
        if (current && !isXPage(tab.url ?? ''))
            throw new Error('Xのページを開いてください。');
        const preferences = await getOptions();
        const accountMode = message.type === 'SAVE_ACCOUNT_MEDIA';
        const target = current ? undefined : accountMode ? await directAccountMedia.prepare(message.tabId, message.mediaTypes) : await directBookmarks.prepare(message.tabId);
        const tabId = message.tabId;
        const requestedPost = current && typeof message.postId === 'string' && /^\d+$/.test(message.postId) ? message.postId : undefined;
        const snap = target ? { pageUrl: target.url ?? 'https://x.com/i/bookmarks', scope: target.scope, documentId: 0, urls: [], posts: [], issues: [], loading: false, bottom: false, y: 0 } : await snapshot(tabId, true, requestedPost);
        if (requestedPost && !snap.posts.includes(requestedPost))
            throw new Error('指定した投稿を確認できません。タイムラインに投稿を表示して再試行してください。');
        const selectedPost = current ? requestedPost ?? snap.posts.find(id => /^\d+$/.test(id)) : undefined;
        if (!current)
            (accountMode ? assertAccountMediaScope : assertBookmarkScope)(snap.pageUrl, snap.scope);
        if (current && snap.pageUrl !== tab.url)
            throw new Error('ページが変わりました。もう一度開始してください。');
        // Never drop unfinished work when starting from a new head/current position.
        const pending = [...this.tasks.values()].filter(task => !['saved', 'skipped', 'canceled'].includes(task.state));
        if (current && this.job?.source === 'current' && pending.length && this.job.postId !== selectedPost)
            throw new Error('別の投稿の未処理ファイルがあります。先にその保存処理を再開して完了してください。');
        if (!current && this.job?.source === 'current' && pending.length)
            throw new Error('個別保存の未処理画像があります。先にその保存処理を再開して完了してください。');
        if (this.job && this.job.scope !== snap.scope && pending.length)
            throw new Error('別の対象に未処理画像があります。元のページで再開して保存を終えてください。');
        let likeIssue;
        if (current && selectedPost && (await chrome.storage.local.get('likeOnSave')).likeOnSave === true) {
            try {
                await likePost(tabId, selectedPost);
            }
            catch (error) {
                likeIssue = `いいね: ${errorText(error)}`;
            }
        }
        const stored = await chrome.storage.local.get(null);
        const previous = this.job?.scope === snap.scope ? this.job : undefined;
        const bookmark = !current && !accountMode;
        const job = { id: String(Date.now()) + '-' + Math.random().toString(36).slice(2), tabId, url: snap.pageUrl, scope: snap.scope, documentId: snap.documentId, background: !current, cookieStoreId: target?.storeId,
            source: current ? 'current' : accountMode ? 'account' : 'direct', status: 'running', rounds: 0, sourceDone: false, endedBy: '', issues: this.job?.scope === snap.scope && (!current || this.job.postId === selectedPost) ? this.job.issues.filter(issue => !issue.startsWith('ブックマークの通信')) : [], skip: true, settings: settings(message.scrollSettings ?? { maxRounds: preferences.maxPages, maxElapsedMs: preferences.maxSeconds * 1000 }), stable: 0, folder: preferences.folder, fileName: preferences.fileName, saveAs: current && message.saveAs === true, postId: selectedPost };
        if (bookmark) {
            job.coverage = { fromHead: true, chainIntact: true, structureComplete: true };
            job.issues = [...new Set([...job.issues, ...(previous?.notListed ?? [])])];
            job.resolvedNotes = previous?.resolvedNotes;
            job.issueSeenAt = previous?.issueSeenAt;
            job.resolvedSummary = previous?.resolvedSummary;
        }
        // Save the new job, archive and carried queue before removing the old queue.
        const carried = { [this.jobKey]: job };
        const archiveKey = this.jobKey + 'Archive';
        let archiveId = stored[archiveKey]?.job?.id;
        if (bookmark && previous && (previous.issues.length || previous.notListed?.length || previous.unavailable?.length || previous.resolvedNotes?.length)) {
            const taskStates = {};
            for (const task of this.tasks.values())
                taskStates[task.state] = (taskStates[task.state] ?? 0) + 1;
            carried[archiveKey] = { job: previous, taskStates, archivedAt: Date.now() };
            archiveId = previous.id;
        }
        const pagePrefix = this.jobKey + ':page:';
        const oldKeys = Object.keys(stored).filter(key => (key.startsWith(this.taskPrefix) || key.startsWith(pagePrefix)) &&
            !(archiveId && (key.startsWith(this.taskPrefix + archiveId + ':') || key.startsWith(pagePrefix + archiveId + ':'))));
        for (const task of pending)
            carried[this.taskPrefix + job.id + ':' + mediaKey(task.media)] = { ...task, state: task.state === 'failed' ? (task.downloadId ? 'downloading' : 'pending') : task.state, error: undefined };
        await chrome.storage.local.set(carried);
        this.job = job;
        this.checkpoints = [];
        this.tasks = new Map(pending.map(task => [mediaKey(task.media), carried[this.taskPrefix + job.id + ':' + mediaKey(task.media)]]));
        if (oldKeys.length)
            await chrome.storage.local.remove(oldKeys);
        // Native bookmark responses are authoritative; do not mix visible recommendations in.
        if (current)
            await this.enqueue(domPage(snap));
        if (likeIssue)
            job.issues.push(likeIssue);
        if (current) {
            job.sourceDone = !snap.loading && !snap.issues.length;
            job.endedBy = 'current-post';
            await this.persist();
        }
        else if (job.source === 'loaded') {
            job.sourceDone = !snap.loading && !snap.issues.length;
            job.endedBy = 'loaded-only';
            job.issues.push('ブックマークの通信を確認できないため、読み込み済みの画像のみが対象です。拡張機能を再読み込みし、Xのブックマーク画面も再読み込みして再試行してください。自動スクロールは行いません。');
            await this.persist();
        }
        await this.reconcile().catch(() => { });
        this.kick();
        return this.readStatus();
    }
    async enqueue(page) {
        // A current-post snapshot lists files without their post; the selected post carries them.
        const postId = this.job.source === 'current' ? this.job.postId : undefined;
        const additions = page.media.filter(media => !this.tasks.has(mediaKey(media)))
            .map(media => media.postId || !postId || (!media.kind && page.imageSources) ? media : { ...media, postId });
        const confirmed = this.job.skip ? await this.history.confirmedMany(additions) : new Map();
        // Index each file's post for search; older saved records gain it here too.
        try {
            await this.history.rememberPosts(additions, page.imageSources);
        }
        catch { /* Search falls back to bookmarks. */ }
        const rows = {};
        for (const media of additions) {
            const task = { media, state: confirmed.get(mediaKey(media)) != null ? 'skipped' : 'pending' };
            rows[this.key(mediaKey(media))] = task;
        }
        if (Object.keys(rows).length)
            await chrome.storage.local.set(rows);
        for (const task of Object.values(rows))
            this.tasks.set(mediaKey(task.media), task);
        if (Object.keys(rows).length)
            this.signal();
        if (bookmarkJob(this.job)) {
            for (const issue of page.issues)
                if (!this.job.issues.includes(issue))
                    this.job.issues.push(issue);
            await observeIssues(this.job, page, this.taskPrefix);
        }
        const resolved = new Set(bookmarkJob(this.job) ? [] : [
            ...(page.verifiedBookmarkEntryIds ?? []).map(id => `未対応の投稿項目: ${id}`),
            ...(page.verifiedQuotePostIds ?? []).map(id => `投稿 ${id}: 引用投稿の画像を確認できません。`),
        ]);
        for (const item of bookmarkJob(this.job) ? [] : page.unavailable ?? []) {
            resolved.add(item.kind === 'post' ? `未対応の投稿項目: tweet-${item.postId}` : `投稿 ${item.postId}: 引用投稿の画像を確認できません。`);
            if (item.kind === 'post')
                resolved.add(`投稿 ${item.postId}: 非公開・削除・取得不能のため画像の有無を確認できません。`);
        }
        if (page.unavailable?.length || this.job.unavailable?.length) {
            const unavailable = new Map();
            for (const item of this.job.unavailable ?? []) {
                const recovered = item.kind === 'post' ? page.verifiedBookmarkEntryIds?.includes('tweet-' + item.postId) : page.verifiedQuotePostIds?.includes(item.postId);
                if (!recovered)
                    unavailable.set(item.kind + item.postId, item);
            }
            for (const item of page.unavailable ?? [])
                unavailable.set(item.kind + item.postId, item);
            this.job.unavailable = [...unavailable.values()];
        }
        const completePostIds = new Set(page.verifiedPostIds);
        if (!bookmarkJob(this.job))
            this.job.issues = this.job.issues.filter(issue => {
                if (resolved.has(issue))
                    return false;
                const [, postId, description] = issue.match(/^投稿 (\d+): (.*)$/) ?? [];
                return !completePostIds.has(postId) || !/全画像|読み込まれていない画像|非表示の画像|動画の全データ|投稿データが欠落|非公開・削除・取得不能/.test(description);
            });
        for (const issue of page.issues)
            if (!this.job.issues.includes(issue))
                this.job.issues.push(issue);
        await this.persist();
    }
    finishCoverage(job) {
        if (!job.coverage?.chainIntact || !job.coverage.structureComplete)
            return;
        const seen = new Set(this.checkpoints.flatMap(page => page.postIds));
        job.coverage.posts = seen.size;
        job.coverage.completedAt = Date.now();
        job.notListed ?? (job.notListed = []);
    }
    kick() {
        if (this.running)
            return;
        this.running = this.run().catch(async (error) => {
            if (this.job) {
                this.job.status = 'paused';
                this.job.endedBy = errorText(error);
                try {
                    await this.persist();
                }
                catch { /* Retry persistence on the next wake. */ }
            }
        }).finally(() => { this.running = undefined; this.started = false; });
    }
    async run() {
        await this.init();
        const job = this.job;
        if (!job || job.status !== 'running')
            return;
        this.started = true;
        if (job.source !== 'current')
            (job.source === 'account' ? assertAccountMediaScope : assertBookmarkScope)(job.url, job.scope);
        if (job.source === 'direct')
            await directBookmarks.check(job.cookieStoreId, job.scope);
        if (job.source === 'account')
            await directAccountMedia.check(job.cookieStoreId, job.scope);
        // Downloads are processed while the next page is collected, at most four.
        let collecting = true;
        const workers = Array.from({ length: job.source === 'current' ? 1 : 4 }, () => (async () => {
            while (job.status === 'running') {
                const task = [...this.tasks.values()].find(task => ['pending', 'starting', 'downloading'].includes(task.state) && !active.has(mediaKey(task.media)));
                if (!task) {
                    if (!collecting && ![...this.tasks.values()].some(t => ['pending', 'starting', 'downloading'].includes(t.state)))
                        break;
                    await this.nap(100);
                    continue;
                }
                active.add(mediaKey(task.media));
                try {
                    await this.transfer(task);
                }
                catch (error) {
                    job.status = 'paused';
                    job.endedBy = errorText(error);
                }
                finally {
                    active.delete(mediaKey(task.media));
                    this.signal();
                }
            }
        })());
        const startedAt = performance.now();
        let pacingMs = 0;
        // Keep the cumulative page count, with a durable allowance for this run.
        const roundStart = job.roundStart ?? 0;
        let sourceError;
        try {
            while (job.status === 'running' && !job.sourceDone) {
                if (job.rounds - roundStart >= job.settings.maxRounds || performance.now() - startedAt - pacingMs >= job.settings.maxElapsedMs) {
                    job.sourceDone = true;
                    job.endedBy = job.rounds - roundStart >= job.settings.maxRounds ? 'max-rounds' : 'max-time';
                    await this.persist();
                    break;
                }
                // Bound the durable queue as well as the transfer concurrency.
                if ([...this.tasks.values()].filter(t => ['pending', 'starting', 'downloading'].includes(t.state)).length > 48) {
                    await this.nap(100);
                    continue;
                }
                if (job.source === 'network' || job.source === 'direct' || job.source === 'account') {
                    if (job.source !== 'account' && job.rounds > roundStart) {
                        const waitStarted = performance.now();
                        await delay(BOOKMARK_PACE_MS);
                        pacingMs += performance.now() - waitStarted;
                    }
                    if (job.status !== 'running')
                        break;
                    const page = job.source === 'account' ? await directAccountMedia.page(job.cookieStoreId, job.scope, job.cursor) : job.source === 'direct' ? await directBookmarks.page(job.cookieStoreId, job.scope, job.cursor, job.tabId) : await (async () => {
                        const result = await network(job.tabId, 'page', job.cursor, job.scope);
                        if (!result.available || !result.page)
                            throw new Error('ブックマークの通信を確認できません。対象ページを再読み込みして再開してください。');
                        return result.page;
                    })();
                    if (job.status !== 'running')
                        break;
                    await this.enqueue(page); // Durable image queue first, cursor second.
                    if (job.status !== 'running')
                        break;
                    if (page.cursor && (page.cursor === job.cursor || this.checkpoints.some(row => row.cursor === page.cursor))) {
                        if (job.coverage) {
                            job.recoverableCursorRepeat || (job.recoverableCursorRepeat = job.coverage.chainIntact);
                            job.coverage.chainIntact = false;
                        }
                        throw new Error(CURSOR_REPEAT);
                    }
                    // An incomplete response must not erase the position used to retry it.
                    if (!page.ended && !page.cursor)
                        throw new Error('次の取得位置が不明です。取得位置と未処理画像を保持して停止しました。');
                    const before = { cursor: job.cursor, rounds: job.rounds, timelineEnded: job.timelineEnded, sourceDone: job.sourceDone,
                        endedBy: job.endedBy, coverage: job.coverage && { ...job.coverage }, recoverableCursorRepeat: job.recoverableCursorRepeat,
                        issues: job.issues, notListed: job.notListed, resolvedNotes: job.resolvedNotes };
                    const row = job.coverage && { previousCursor: job.cursor, cursor: page.cursor, postIds: page.seenBookmarkPostIds ?? [],
                        ...(page.unconfirmedBookmarkPostIds?.length ? { unconfirmedPostIds: page.unconfirmedBookmarkPostIds } : {}) };
                    if (job.coverage && !page.bookmarkStructureComplete)
                        job.coverage.structureComplete = false;
                    if (job.coverage && page.xWebCursorEnd && job.recoverableCursorRepeat)
                        job.coverage.chainIntact = true;
                    job.recoverableCursorRepeat = undefined;
                    job.cursor = page.cursor;
                    job.rounds++;
                    if (row)
                        this.checkpoints.push(row);
                    if (page.ended) {
                        job.timelineEnded = true;
                        job.sourceDone = true;
                        job.endedBy = 'timeline-end';
                        this.finishCoverage(job);
                    }
                    try {
                        await this.persist(row ? { [this.checkpointKey(job.rounds)]: row } : {});
                    }
                    catch (error) {
                        if (row)
                            this.checkpoints.pop();
                        Object.assign(job, before);
                        throw error;
                    }
                }
                else {
                    const started = Date.now();
                    let missing = job.issues.filter(issue => issue.includes('読み込まれていない画像') || issue.includes('非表示の画像'));
                    while (job.status === 'running') {
                        const snap = await snapshot(job.tabId, job.source === 'current', job.postId);
                        if (snap.scope !== job.scope || snap.documentId !== job.documentId)
                            throw new Error('画像の読み込み中にページ・アカウントが変わりました。');
                        await this.enqueue(domPage(snap));
                        // A transient lazy-image warning disappears only after re-reading its slot.
                        job.issues = job.issues.filter(issue => !missing.includes(issue) || snap.issues.includes(issue));
                        missing = snap.issues;
                        if (!snap.loading && !snap.issues.length) {
                            job.sourceDone = true;
                            break;
                        }
                        if (snap.issues.some(issue => /全画像.*一覧を確認できません/.test(issue)) && !snap.loading)
                            throw new Error('対象投稿の全メディア情報を取得できません。表示データを確認できる状態で再試行してください。');
                        if (Date.now() - started >= Math.max(3000, job.settings.waitMsPerRound))
                            throw new Error('読み込み途中の画像があります。スクロールせずに未解決として停止しました。');
                        await delay(100);
                    }
                    await this.persist();
                }
            }
        }
        catch (error) {
            sourceError = error;
            job.sourceDone = true;
            job.endedBy = errorText(error);
            if (error instanceof Error && 'retryAt' in error && typeof error.retryAt === 'number')
                job.retryAt = error.retryAt;
        }
        finally {
            collecting = false;
            this.signal();
        }
        await Promise.all(workers);
        if (bookmarkJob(job) && job.timelineEnded && job.coverage?.chainIntact && job.coverage.structureComplete) {
            await recordIssueCoverage(job, this.jobKey, new Set(this.checkpoints.flatMap(page => [...page.postIds, ...(page.unconfirmedPostIds ?? [])])));
        }
        if (!sourceError && job.status === 'running')
            await this.reconcile();
        if (sourceError) {
            job.status = 'paused';
        }
        else if (job.status === 'running') {
            const incomplete = job.issues.length || job.unavailable?.length || job.notListed?.length ||
                (job.coverage && (!job.coverage.chainIntact || !job.coverage.structureComplete)) ||
                [...this.tasks.values()].some(t => t.state === 'failed' || (job.source !== 'current' && t.state === 'canceled'));
            job.status = (job.endedBy === 'timeline-end' || job.source === 'current') && !incomplete ? 'done' : 'review';
        }
        await this.persist();
    }
    async transfer(task) {
        if (!task.downloadId && ['pending', 'starting'].includes(task.state) && this.job.skip) {
            const confirmed = await this.history.confirmedMany([task.media]);
            if (confirmed.get(mediaKey(task.media)) != null) {
                task.state = 'skipped';
                await this.taskWrite(task);
                return;
            }
        }
        if (task.state === 'starting' && !task.downloadId) {
            // Recover the small download()/persist gap only when exactly one match is proven.
            const matches = await chrome.downloads.search({ url: task.media.origUrl, startedAfter: new Date(task.startedAt).toISOString() });
            if (matches.length === 1)
                task.downloadId = matches[0].id;
        }
        if (!task.downloadId) {
            task.state = 'starting';
            task.startedAt = Date.now();
            await this.taskWrite(task);
            try {
                task.downloadId = await chrome.downloads.download({ url: task.media.origUrl, filename: downloadFileName(task.media, { folder: this.job.folder ?? '', fileName: this.job.fileName ?? DEFAULT_OPTIONS.fileName }), conflictAction: 'uniquify', saveAs: this.job.saveAs ?? this.job.source === 'current' });
            }
            catch (error) {
                const message = errorText(error);
                task.state = this.job.source === 'current' && userCanceled(message) ? 'canceled' : 'failed';
                task.error = task.state === 'canceled' ? undefined : message;
                await this.taskWrite(task);
                return;
            }
            task.state = 'downloading';
            await this.taskWrite(task);
        }
        const deadline = Date.now() + (task.media.kind === 'video' ? 600000 : 120000);
        while (true) {
            // Subscribe before reading the state, so a change between them is not missed.
            const change = downloadChange(task.downloadId, 1000);
            try {
                // A monitoring failure retains the ID, rather than starting a second transfer.
                const [item] = await chrome.downloads.search({ id: task.downloadId });
                if (!item || item.state === 'interrupted') {
                    task.state = this.job.source === 'current' && userCanceled(item?.error) ? 'canceled' : 'failed';
                    task.error = task.state === 'canceled' ? undefined : item?.error ?? 'ダウンロードの状態を確認できません。';
                    task.downloadId = undefined;
                    await this.taskWrite(task);
                    return;
                }
                if (item.state === 'complete') {
                    if (!isMediaDownload(item, task.media)) {
                        task.state = 'failed';
                        task.error = '保存ファイルの形式・URL・存在を確認できません。';
                        task.downloadId = undefined;
                        await this.taskWrite(task);
                        return;
                    }
                    // History write failure keeps the complete ID, so retry only the record.
                    await this.history.record(task.media, task.downloadId);
                    task.state = 'saved';
                    task.error = undefined;
                    await this.taskWrite(task);
                    return;
                }
                if (Date.now() >= deadline) {
                    await chrome.downloads.cancel(task.downloadId);
                    const [after] = await chrome.downloads.search({ id: task.downloadId });
                    if (after?.state === 'complete')
                        continue;
                    if (after?.state !== 'interrupted')
                        throw new Error('転送の停止を確認できません。ダウンロードIDを保持しました。');
                    task.state = 'failed';
                    task.error = 'ファイルの転送が時間切れになりました。';
                    task.downloadId = undefined;
                    await this.taskWrite(task);
                    return;
                }
                await change.wait;
            }
            finally {
                change.cancel();
            }
        }
    }
}
// Shared by the four workers, reserved before the first asynchronous call.
const active = new Set();
const POST_PREFIX = 'localSaveRequest:';
export class PostSaveQueue {
    constructor() {
        this.requests = new Map();
        this.control = Promise.resolve();
    }
    async init() {
        if (!this.initialized)
            this.initialized = (async () => {
                const stored = await chrome.storage.local.get(null);
                const requests = Object.entries(stored).filter(([key]) => key.startsWith(POST_PREFIX)).map(([, row]) => row);
                // storage.get(null) does not guarantee insertion order across worker restarts.
                for (const row of requests.sort((a, b) => a.order - b.order))
                    this.requests.set(row.id, row);
            })().catch(error => { this.initialized = undefined; throw error; });
        await this.initialized;
    }
    write(request) { return chrome.storage.local.set({ [POST_PREFIX + request.id]: request }); }
    accept(tabId, postId) {
        const result = this.control.then(async () => {
            await this.init();
            const tab = await chrome.tabs.get(tabId);
            if (!isXPage(tab.url ?? ''))
                throw new Error('Xのページを開いてください。');
            const snap = await snapshot(tabId, true, postId);
            if (snap.pageUrl !== tab.url || !snap.posts.includes(postId))
                throw new Error('指定した投稿を確認できません。タイムラインに投稿を表示して再試行してください。');
            const preferences = await getOptions();
            const shared = await chrome.storage.local.get('likeOnSave');
            if (shared.likeOnSave === true) {
                try {
                    await likePost(tabId, postId);
                }
                catch (error) {
                    snap.issues.push(`いいね: ${errorText(error)}`);
                }
            }
            const order = [...this.requests.values()].reduce((max, row) => Math.max(max, row.order), 0) + 1;
            const request = { id: String(Date.now()) + '-' + Math.random().toString(36).slice(2), order, tabId, postId, snap, preferences, state: 'queued' };
            await this.write(request); // Acknowledge only after the reservation is durable.
            this.requests.set(request.id, request);
            this.kick();
            return this.status(tabId, postId, request.id);
        });
        this.control = result.catch(() => { });
        return result;
    }
    async status(tabId, postId, id) {
        await this.init();
        const request = this.requests.get(id);
        if (!request || request.tabId !== tabId || request.postId !== postId)
            return { unavailable: true, busy: false };
        if (this.current?.request.id === id) {
            const status = await this.current.saves.status();
            if (status.job)
                return status;
        }
        if (request.result)
            return request.result;
        return { job: { id, tabId, postId, source: 'current', status: 'running', issues: [], endedBy: 'queued' }, stats: { total: 0, success: 0, skipped: 0, failed: 0, pending: 0 }, busy: true, queued: true };
    }
    async summary() {
        await this.init();
        return { pending: [...this.requests.values()].filter(r => r.state !== 'finished').length, review: [...this.requests.values()].filter(r => r.state === 'finished' && r.result?.job?.status !== 'done').length };
    }
    kick() {
        if (this.running)
            return;
        let succeeded = false;
        this.running = this.run().then(() => { succeeded = true; }).catch(console.error).finally(() => {
            this.current = undefined;
            this.running = undefined;
            if (succeeded && [...this.requests.values()].some(r => r.state !== 'finished'))
                this.kick();
        });
    }
    async run() {
        await this.init();
        while (true) {
            const request = [...this.requests.values()].find(r => r.state !== 'finished');
            if (!request)
                break;
            const saves = new SaveJobs('localSaveJob:' + request.id, 'localSaveTask:' + request.id + ':');
            request.state = 'running';
            await this.write(request);
            this.current = { request, saves };
            await saves.captured(request.id, request.tabId, request.postId, request.snap, request.preferences);
            const result = await saves.finish();
            // Keep failures and issues for inspection; they never block the next reservation.
            request.result = result;
            request.state = 'finished';
            request.keys = saves.storageKeys();
            await this.write(request);
            this.current = undefined;
            // Retain the latest 100 successful results; unresolved reservations are never pruned.
            const completed = [...this.requests.values()].filter(r => r.state === 'finished' && r.result?.job?.status === 'done');
            const prune = completed.slice(0, Math.max(0, completed.length - 100));
            // Recorded keys avoid reading all saved IDs; older results without them need one full read.
            const stored = prune.some(old => !old.keys) ? await chrome.storage.local.get(null) : {};
            for (const old of prune) {
                const keys = old.keys ?? Object.keys(stored).filter(key => key === 'localSaveJob:' + old.id || key.startsWith('localSaveTask:' + old.id + ':'));
                await chrome.storage.local.remove([...new Set([POST_PREFIX + old.id, ...keys])]);
                this.requests.delete(old.id);
            }
        }
    }
}
