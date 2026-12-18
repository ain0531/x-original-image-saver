import { directBookmarks } from './direct-bookmarks.js';
import { graphqlOperation, graphqlUrls } from './x-client.js';

export type BookmarkFolder = { id: string; name: string };
export const BOOKMARK_FOLDER_KEY = 'specialSaveBookmarkFolders';
type Selection = { id: string; name: string };
const folderTimeout = 'Xのフォルダ操作が時間切れになりました。Xで状態を確認して再試行してください。';
function checkDeadline(deadline: number): void {
  if (Date.now() >= deadline) throw new Error(folderTimeout);
}
export class BookmarkFolders {
  private captures: Promise<void> = Promise.resolve();
  // X rejects overlapping folder requests, so consecutive special saves (and
  // option-page listings) reach X one at a time in arrival order.
  private queue: Promise<unknown> = Promise.resolve();
  private authentication = new Map<string, { at: number; headers: Record<string, string> }>();
  constructor() {
    // Observe the actual Web client's headers even when its fetch reference was
    // bound before our MAIN-world observer installed. Never replay transaction IDs.
    chrome.webRequest.onBeforeSendHeaders.addListener(details => {
      const operation = graphqlOperation(details.url);
      if (details.tabId < 0 || !operation || ['BookmarkFoldersSlice', 'bookmarkTweetToFolder'].includes(operation)) return;
      this.captures = this.captures.then(async () => {
        const identity = await directBookmarks.login(details.tabId);
        const captured = Object.fromEntries((details.requestHeaders ?? []).map(item => [item.name.toLowerCase(), item.value ?? '']));
        if (!captured.authorization?.startsWith('Bearer ') || captured['x-csrf-token'] !== identity.csrf || captured['x-guest-token']) return;
        const headers: Record<string, string> = {};
        for (const name of ['authorization', 'x-csrf-token', 'x-twitter-auth-type', 'x-twitter-active-user', 'x-twitter-client-language', 'x-act-as-user-id']) {
          if (captured[name]) headers[name] = captured[name];
        }
        this.authentication.set(identity.scope, { at: Date.now(), headers });
      }).catch(() => {});
    }, { urls: graphqlUrls }, ['requestHeaders']);
  }
  private async nativeHeaders(identity: { storeId: string; scope: string; csrf: string }, deadline: number): Promise<Record<string, string>> {
    const current = async () => {
      await this.captures;
      await directBookmarks.check(identity.storeId, identity.scope);
      checkDeadline(deadline);
      const saved = this.authentication.get(identity.scope);
      return saved && Date.now() - saved.at < 300000 && saved.headers['x-csrf-token'] === identity.csrf ? saved.headers : undefined;
    };
    const saved = await current();
    if (saved) return saved;
    // A short native page load establishes the client's real authentication
    // without requiring the user to open a folder picker or replay a request.
    const tab = await chrome.tabs.create({ url: 'https://x.com/home', active: false });
    const stopAt = Math.min(Date.now() + 10000, deadline);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const captureTimeout = () => new Error('X標準通信の認証情報を自動取得できませんでした。フォルダ通信は開始していません。');
    const poll = async () => {
      while (Date.now() < stopAt) {
        const observed = await current();
        if (observed && Date.now() < stopAt) return observed;
        await new Promise<void>(resolve => setTimeout(resolve, 100));
      }
      throw captureTimeout();
    };
    try {
      return await Promise.race([
        poll(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(captureTimeout()), Math.max(0, stopAt - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (tab.id !== undefined) await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
  private serial<T>(task: (deadline: number) => Promise<T>): Promise<T> {
    const duration = 60000;
    const deadline = Date.now() + duration;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = this.queue.then(() => { checkDeadline(deadline); return task(deadline); });
    const bounded = Promise.race([
      result,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(folderTimeout)), duration); }),
    ]).finally(() => clearTimeout(timer));
    this.queue = bounded.catch(() => {});
    return bounded;
  }
  async clear() { await chrome.storage.local.remove(BOOKMARK_FOLDER_KEY); return {}; }
  private async settingsAccount(tabId: number, identity: { storeId: string; scope: string }): Promise<string> {
    const cookies = await chrome.cookies.getAll({ url: 'https://x.com/', storeId: identity.storeId });
    await directBookmarks.check(identity.storeId, identity.scope);
    const twid = cookies.find(cookie => cookie.name === 'twid')?.value;
    let userId: string | undefined;
    try { userId = twid ? /^"?u=(\d+)"?$/.exec(decodeURIComponent(twid))?.[1] : undefined; } catch { /* Older sessions can still use their verified login key. */ }
    return userId ? `x-bookmark-account:${identity.storeId}:${userId}` : identity.scope;
  }
  private async selection(account: string, legacyScope: string): Promise<Selection | undefined> {
    const stored = ((await chrome.storage.local.get(BOOKMARK_FOLDER_KEY))[BOOKMARK_FOLDER_KEY] ?? {}) as Record<string, Selection>;
    const selected = stored[account] ?? stored[legacyScope];
    if (selected && account !== legacyScope && !stored[account]) {
      stored[account] = selected; delete stored[legacyScope];
      await chrome.storage.local.set({ [BOOKMARK_FOLDER_KEY]: stored });
    }
    return selected;
  }
  private async run(tabId: number, operation: 'list' | 'add', identity: { storeId: string; scope: string; csrf: string }, deadline: number, folderId?: string, postId?: string): Promise<any> {
    await directBookmarks.check((await directBookmarks.login(tabId)).storeId, identity.scope);
    const cacheKey = 'bookmarkFolderTemplates:' + identity.scope;
    const cached = (await chrome.storage.session.get(cacheKey))[cacheKey] as { at: number; templates: unknown } | undefined;
    // Chrome requires JSON-serializable arguments, including nested properties.
    const templates = JSON.parse(JSON.stringify(cached && Date.now() - cached.at < 3600000 ? cached.templates ?? {} : {}));
    const account = await this.settingsAccount(tabId, identity);
    const expectedUserId = /^x-bookmark-account:[^:]+:(\d+)$/.exec(account)?.[1] ?? '';
    checkDeadline(deadline);
    const nativeHeaders = await this.nativeHeaders(identity, deadline);
    const apiCsrf = await directBookmarks.routeIdentity(identity, 'https://api.x.com/').then(value => value.csrf, () => '');
    // Install lazily too: pages that were already open when the extension updated
    // need no manual visit to X's folder picker. The reader is versioned/idempotent.
    checkDeadline(deadline);
    await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['dist/bookmark-folder-reader.js'] });
    checkDeadline(deadline);
    const results = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: async (operation, csrf, folderId, postId, templates, expectedUserId, nativeHeaders, apiCsrf, deadline) => {
        const reader = (window as any).__xOriginalBookmarkFolders;
        if (!reader) throw new Error('Xのフォルダ取得処理を開始できませんでした。再試行してください。');
        return reader(operation, csrf, folderId, postId, templates, expectedUserId, nativeHeaders, apiCsrf, deadline);
      }, args: [operation, identity.csrf, folderId ?? '', postId ?? '', templates, expectedUserId, nativeHeaders, apiCsrf, deadline],
    });
    const current = await directBookmarks.login(tabId);
    checkDeadline(deadline);
    if (current.scope !== identity.scope) throw new Error('処理中にXのアカウントが変わりました。再読み込みしてください。');
    const result = results[0]?.result;
    if (!result?.ok) throw new Error(result?.error ?? 'Xのフォルダ操作の応答を確認できません。');
    if (result.templates) await chrome.storage.session.set({ [cacheKey]: { at: Date.now(), templates: result.templates } });
    return result;
  }
  list(tabId: number) { return this.serial(deadline => this.listNow(tabId, deadline)); }
  select(tabId: number, expectedAccount: string, folderId: string) { return this.serial(deadline => this.selectNow(tabId, expectedAccount, folderId, deadline)); }
  add(tabId: number, postId: string) { return this.serial(deadline => this.addNow(tabId, postId, deadline)); }
  private async listNow(tabId: number, deadline: number) {
    const identity = await directBookmarks.login(tabId);
    const account = await this.settingsAccount(tabId, identity);
    const result = await this.run(tabId, 'list', identity, deadline);
    return { folders: result.folders as BookmarkFolder[], account, selected: await this.selection(account, identity.scope) };
  }
  private async selectNow(tabId: number, expectedAccount: string, folderId: string, deadline: number) {
    const current = await this.listNow(tabId, deadline);
    if (current.account !== expectedAccount) throw new Error('Xのアカウントが変わりました。一覧を読み込み直してください。');
    const folder = current.folders.find(folder => folder.id === folderId);
    if (folderId && !folder) throw new Error('指定されたフォルダは存在しません。一覧を更新してください。');
    const stored = ((await chrome.storage.local.get(BOOKMARK_FOLDER_KEY))[BOOKMARK_FOLDER_KEY] ?? {}) as Record<string, Selection>;
    checkDeadline(deadline);
    if (folder) stored[current.account] = folder; else delete stored[current.account];
    await chrome.storage.local.set({ [BOOKMARK_FOLDER_KEY]: stored });
    return { selected: folder };
  }
  private async addNow(tabId: number, postId: string, deadline: number) {
    const identity = await directBookmarks.login(tabId);
    const account = await this.settingsAccount(tabId, identity);
    const selected = await this.selection(account, identity.scope);
    if (!selected) return { configured: false };
    // The destination was validated when selected. The reader verifies the exact
    // folder and post after registration, without depending on an unfiltered list.
    const result = await this.run(tabId, 'add', identity, deadline, selected.id, postId);
    if (result.verified !== true) throw new Error('指定フォルダ内への保存を確認できません。再試行してください。');
    const folder = typeof result.folderName === 'string' ? { ...selected, name: result.folderName } : selected;
    return { configured: true, folder };
  }
}
