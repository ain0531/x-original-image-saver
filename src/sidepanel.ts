import { captureXSourceDetail, exportXSource } from './x-source.js';
import type { XSourceBatchResult } from './x-source-batch.js';

const LEGACY_STORAGE_KEY_SAVED_MEDIA = "savedMediaKeys";
const versionElement = document.getElementById('version');
if (versionElement) versionElement.textContent = `バージョン ${chrome.runtime.getManifest?.()?.version ?? ''}`;

type SaveStats = {
  total: number;
  skipped: number;
  success: number;
  failed: number;
  canceled?: number;
};

type SaveResponse =
  | {
      ok: true;
      stats: SaveStats;
    }
  | {
      ok: false;
      error?: string;
    };

const saveCurrentTweetButton = document.getElementById(
  "save-current-tweet"
) as HTMLButtonElement | null;

const saveAllVisibleButton = document.getElementById(
  "save-all-visible"
) as HTMLButtonElement | null;
const bulkModeInput = document.getElementById('bulk-save-mode') as HTMLSelectElement | null;
const accountVideosInput = document.getElementById('account-save-videos') as HTMLInputElement | null;
const accountImagesInput = document.getElementById('account-save-images') as HTMLInputElement | null;
function describeBulkMode(): void {
  const mediaTypes = document.getElementById('account-media-types');
  if (mediaTypes) mediaTypes.hidden = bulkModeInput?.value !== 'account';
  const description = document.getElementById('bulk-save-description');
  if (description) description.textContent = bulkModeInput?.value === 'account'
    ? '現在開いているアカウントのメディアを保存します。'
    : 'ブックマークに保存された投稿から動画と画像を保存します。';
}
bulkModeInput?.addEventListener('change', describeBulkMode);

const clearSavedHistoryButton = document.getElementById(
  "clear-saved-history"
) as HTMLButtonElement | null;
const exportXSourceButton = document.getElementById('export-x-source') as HTMLButtonElement | null;
const captureXSourceButton = document.getElementById('capture-x-source-batch') as HTMLButtonElement | null;

const checkCurrentSavedListInput = document.getElementById(
  "check-current-saved-list"
) as HTMLInputElement | null;
const specifySaveLocationInput = document.getElementById('specify-save-location') as HTMLInputElement | null;
let saveLocationSettingWrite: Promise<void> = Promise.resolve();
specifySaveLocationInput?.addEventListener('change', () => {
  const checked = specifySaveLocationInput.checked;
  saveLocationSettingWrite = saveLocationSettingWrite.catch(() => {}).then(() => chrome.storage.local.set({ specifySaveLocation: checked }));
  void saveLocationSettingWrite.catch(error => setStatus(`設定を保存できません: ${String(error)}`));
});
const likeOnSaveInput = document.getElementById('like-on-save') as HTMLInputElement | null;
let likeSettingWrite: Promise<void> = Promise.resolve();
likeOnSaveInput?.addEventListener('change', () => {
  const checked = likeOnSaveInput.checked;
  likeSettingWrite = likeSettingWrite.catch(() => {}).then(() => chrome.storage.local.set({ likeOnSave: checked }));
  void likeSettingWrite.catch(error => setStatus(`設定を保存できません: ${String(error)}`));
});
const unreadOnlyInput = document.getElementById('unread-only') as HTMLInputElement | null;
let unreadSettingWrite: Promise<void> = Promise.resolve();
unreadOnlyInput?.addEventListener('change', () => {
  const checked = unreadOnlyInput.checked;
  unreadSettingWrite = unreadSettingWrite.catch(() => {}).then(async () => {
    const response = await chrome.runtime.sendMessage({ type: 'SET_UNREAD_FILTER', enabled: checked });
    if (!response?.ok) throw new Error(response?.error ?? '応答がありません。');
  });
  void unreadSettingWrite.catch(error => {
    unreadOnlyInput.checked = !checked;
    setStatus(`設定を保存できません: ${error instanceof Error ? error.message : String(error)}`);
  });
});

const checkAllSavedListInput = document.getElementById(
  "check-all-saved-list"
) as HTMLInputElement | null;

const statusElement = document.getElementById("status") as HTMLDivElement | null;

function setStatus(message: string): void {
  if (statusElement) {
    statusElement.textContent = message;
  }
}

function formatStats(title: string, stats: SaveStats): string {
  return [
    title,
    "",
    `検出ファイル: ${stats.total}`,
    `保存済みスキップ: ${stats.skipped}`,
    `保存完了: ${stats.success}`,
    `保存失敗: ${stats.failed}`,
    `キャンセル: ${stats.canceled ?? 0}`,
  ].join("\n");
}

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });

  return tabs[0] ?? null;
}

async function getSavedMediaCount(): Promise<number> {
  const stored = await chrome.storage.local.get(null);
  return Object.keys(stored).filter(key => key.startsWith('savedImage:') || key.startsWith('savedVideo:')).length;
}
async function initializeSidePanel(): Promise<void> {
  if (bulkModeInput) bulkModeInput.value = 'bookmarks';
  if (accountVideosInput) accountVideosInput.checked = true;
  if (accountImagesInput) accountImagesInput.checked = true;
  describeBulkMode();
  const stored = await chrome.storage.local.get(['imageSaverOptions', 'likeOnSave', 'specifySaveLocation']);
  if (specifySaveLocationInput) specifySaveLocationInput.checked = stored.specifySaveLocation === true;
  if (likeOnSaveInput) likeOnSaveInput.checked = stored.likeOnSave === true;
  if (unreadOnlyInput) {
    const unread = await chrome.runtime.sendMessage({ type: 'GET_UNREAD_FILTER' });
    unreadOnlyInput.checked = unread?.ok === true && unread.enabled === true;
  }

  if (checkCurrentSavedListInput) {
    checkCurrentSavedListInput.checked = true;
  }

  if (checkAllSavedListInput) {
    checkAllSavedListInput.checked = true;
  }
}

bindAction(saveCurrentTweetButton, async () => {
  await likeSettingWrite;
  await saveLocationSettingWrite;
  const activeTab = await getActiveTab();

  if (!activeTab?.id) {
    setStatus("開いているタブを確認できません。");
    return;
  }

  setStatus("現在の投稿の画像・動画を保存しています...");

  const response = (await chrome.runtime.sendMessage({
    type: "SAVE_CURRENT_TWEET_IMAGES",
    tabId: activeTab.id,
    tabUrl: activeTab.url ?? "",
    saveAs: specifySaveLocationInput?.checked === true,
    skipPreviouslySaved: checkCurrentSavedListInput?.checked ?? true,
  })) as SaveResponse;

  if (!response?.ok) {
    setStatus(`エラー: ${response?.error ?? "原因を確認できません。"}`);
    return;
  }

  renderProgress(response);
});

bindAction(saveAllVisibleButton, async () => {
  const accountMode = bulkModeInput?.value === 'account';
  const mediaTypes = { videos: accountVideosInput?.checked ?? true, images: accountImagesInput?.checked ?? true };
  if (accountMode && !mediaTypes.videos && !mediaTypes.images) { setStatus('動画または画像を選択してください。'); return; }
  const activeTab = await getActiveTab();

  if (!activeTab?.id) {
    setStatus("開いているタブを確認できません。");
    return;
  }


  setStatus(accountMode ? 'アカウントのメディア一覧を取得しています。必要な場合は取得用タブを一時的に開き、通信後に自動で閉じます...' : "ブックマークの初回データを取得しています。必要な場合は取得用タブを一時的に開き、通信後に自動で閉じます...");

  const response = (await chrome.runtime.sendMessage({
    type: accountMode ? 'SAVE_ACCOUNT_MEDIA' : "SAVE_ALL_VISIBLE_IMAGES",
    ...(accountMode ? { mediaTypes } : {}),
    tabId: activeTab.id,
    tabUrl: activeTab.url ?? "",
    saveAs: false,
    skipPreviouslySaved: checkAllSavedListInput?.checked ?? true,
  })) as SaveResponse;

  if (!response?.ok) {
    setStatus(`エラー: ${response?.error ?? "原因を確認できません。"}`);
    return;
  }

  renderProgress(response);
});

async function withXSourceLock(action: () => Promise<void>): Promise<void> {
  await navigator.locks.request('x-source-snapshot', { ifAvailable: true }, async lock => {
    if (!lock) throw new Error('別の画面でX照合の処理を実行中です。');
    await action();
  });
}

bindAction(exportXSourceButton, () => withXSourceLock(async () => {
  const current = await getActiveTab().then(captureXSourceDetail).catch(() => []);
  setStatus(`X照合ファイルを保存しました（${await exportXSource(current)}件）。`);
}));

bindAction(captureXSourceButton, () => withXSourceLock(async () => {
  setStatus('X投稿の本文を最大5件取得しています。');
  const response = await chrome.runtime.sendMessage({ type: 'CAPTURE_X_SOURCE_BATCH' });
  if (!response?.ok) throw new Error(response?.error ?? 'X投稿の取得結果を確認できません。');
  const result: XSourceBatchResult = response;
  const reasons = {
    'rate-limit': 'Xのレート制限（429）を検知しました。時間をおいてから再実行してください。',
    login: 'Xへのログインが必要です。',
    challenge: 'Xが認証・確認を求めています。',
    unavailable: 'Xが投稿を表示できませんでした。削除は確認できていません。',
    ambiguous: '投稿と画像の一致、または本文を確認できませんでした。',
    timeout: '制限時間内に投稿の詳細を確認できませんでした。',
    'tab-error': '取得用タブでエラーが発生しました。',
    'storage-error': '取得結果をChromeのストレージに保存できませんでした。',
  };
  const lines = [
    `試行 ${result.attempted}件 / 取得 ${result.captured}件 / 削除確認 ${result.unavailable}件 / 未処理 ${result.remaining}件`,
    ...(result.reason ? [`投稿 ${result.postId} で停止しました。${reasons[result.reason]}`] : []),
    ...(result.repeated ? ['同じ投稿で確認できない状態が繰り返されています。'] : []),
  ];
  if (!result.reason || result.captured > 0) {
    try {
      lines.push(`X照合ファイルを保存しました（${await exportXSource()}件）。`);
    } catch (error) {
      lines.push(`X照合ファイルの保存を確認できませんでした。手動で再出力できます。${String(error)}`);
    }
  }
  setStatus(lines.join('\n'));
}));

bindAction(clearSavedHistoryButton, async () => {
  const count = await getSavedMediaCount();

  const confirmed = window.confirm(
    `保存履歴を消去しますか？\n\n保存履歴: ${count}件\n\n重複判定に使う履歴を消去します。保存した画像ファイルは削除されません。`
  );

  if (!confirmed) {
    setStatus("保存履歴の消去をキャンセルしました。");
    return;
  }

  const response = await chrome.runtime.sendMessage({ type: "CLEAR_SAVED_HISTORY" });
  if (!response?.ok) throw new Error(response?.error ?? "応答がありません。");
  setStatus(`保存履歴を消去しました。消去件数: ${response.removed}`);
});

let panelBusy = false;
let jobActive = false;
let watchProgress = false;
let workerBusy = false;
const pauseButton = document.getElementById('pause-save') as HTMLButtonElement | null;
const resumeButton = document.getElementById('resume-save') as HTMLButtonElement | null;
function renderProgress(response: any): void {
  const job = response.job;
  jobActive = job?.status === 'running';
  workerBusy = response.busy === true;
  watchProgress = jobActive || response.busy === true || (response.localQueue?.pending ?? 0) > 0;
  const source = job?.source === 'account' ? `個別アカウントのメディアを取得（スクロールなし）\n対象: ${job.url}` : job?.source === 'direct' ? 'ブックマークのデータを取得（タブなし）' : job?.source === 'network' ? 'ブックマークの投稿データを直接取得（スクロールなし）' : job?.source === 'loaded' ? '読み込み済み画像のみ（スクロールなし）' : '現在の投稿';
  const reasons: Record<string, string> = {
    'timeline-end': '投稿データの末尾まで取得', 'max-rounds': '取得ページ数の上限。続きは未取得',
    'max-time': '取得時間の上限。続きは未取得', 'loaded-only': '読み込み済みの範囲のみ。全件の取得は未確認',
    'current-post': '現在の投稿のみ', 'user-paused': '一時停止',
  };
  const stats = response.stats ?? { total: 0, skipped: 0, success: 0, failed: 0 };
  const coverage = job?.coverage;
  const acquisition = coverage?.posts != null ? `先頭から末尾までに確認したブックマーク投稿: ${coverage.posts}件` :
    coverage && (!coverage.chainIntact || !coverage.structureComplete) ? '全範囲の取得は未確認です。' : '';
  const unavailable = (job?.unavailable ?? []).map((row: { postId: string; kind: string; evidence: string }) =>
    `投稿 ${row.postId}: ${row.kind === 'quote' ? '引用元' : '投稿本体'}をXが取得不能として応答（${row.evidence}）`);
  const notListed = job?.notListed ?? [];
  const hasExclusions = unavailable.length > 0 || notListed.length > 0;
  let title = '停止・要確認';
  if (!job) title = '待機中';
  else if (jobActive) title = '取得・保存中';
  else if (job.endedBy === 'timeline-end' && hasExclusions) {
    if (!job.issues?.length && !stats.failed && !stats.pending && !stats.canceled) title = '取得できたファイルの保存処理は完了・要確認';
  } else if (job.status === 'done') title = stats.canceled ? '対象範囲の処理終了（キャンセルあり）' : '対象範囲の保存完了';
  setStatus([formatStats(title, stats), job ? `経路: ${source}\n取得ページ: ${job.rounds}\n保存待ち・転送中: ${stats.pending ?? 0}\n${reasons[job.endedBy] ?? job.endedBy}` : '',
    acquisition,
    job?.resolvedSummary?.count ? `取得・保存を確認して解消: ${job.resolvedSummary.count}件（最終確認: ${new Date(job.resolvedSummary.evidenceAt).toLocaleString('ja-JP')}、ジョブ ${job.resolvedSummary.jobId}）` : '',
    job?.filesPending ? `全ファイルの保存確認待ち: ${job.filesPending}件` : '',
    unavailable.length ? [`Xが取得不能と明示 ${unavailable.length}件`, ...unavailable].join('\n') : '',
    notListed.length ? [`今回のブックマーク一覧に存在しない・理由未確認 ${notListed.length}件`, ...notListed].join('\n') : '',
    ...(job?.resolvedNotes ?? []),
    ...(job?.issues ?? []), ...(response.failures ?? []), response.localQueue ? `ローカル保存の予約・処理中: ${response.localQueue.pending} / 要確認: ${response.localQueue.review}（対象投稿から再試行）` : ''].filter(Boolean).join('\n'));
  if (pauseButton) pauseButton.disabled = !jobActive;
  if (resumeButton) resumeButton.disabled = !job || jobActive || workerBusy || job.status === 'done';
  setBusy(panelBusy);
}
bindAction(pauseButton, async () => {
  const response = await chrome.runtime.sendMessage({ type: 'PAUSE_SAVE' });
  if (!response?.ok) throw new Error(response?.error ?? '応答がありません。');
  renderProgress(response);
});
bindAction(resumeButton, async () => {
  const response = await chrome.runtime.sendMessage({ type: 'RESUME_SAVE' });
  if (!response?.ok) throw new Error(response?.error ?? '応答がありません。');
  renderProgress(response);
});
function setBusy(busy: boolean): void {
  for (const button of [saveCurrentTweetButton, saveAllVisibleButton, clearSavedHistoryButton, exportXSourceButton, captureXSourceButton]) {
    if (button) button.disabled = busy || jobActive || workerBusy;
  }
}
function bindAction(button: HTMLButtonElement | null, action: () => Promise<void>): void {
  button?.addEventListener("click", () => {
    if (panelBusy) return;
    panelBusy = true;
    setBusy(true);
    void action().catch((error) => setStatus(`エラー: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { panelBusy = false; setBusy(false); });
  });
}
setBusy(true);
void initializeSidePanel().catch((error) => setStatus(`設定を読み込めません: ${error instanceof Error ? error.message : String(error)}`))
  .finally(() => setBusy(false));
async function refreshProgress(): Promise<void> {
  if (panelBusy) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_SAVE_STATUS' });
    if (response?.ok) renderProgress(response);
  } catch (error) { setStatus(`エラー: ${error instanceof Error ? error.message : String(error)}`); }
}
void refreshProgress();
setInterval(() => { if (watchProgress) void refreshProgress(); }, 1000);

const mediaSearchInput = document.getElementById('media-search-id') as HTMLInputElement | null;
const mediaSearchStartButton = document.getElementById('media-search-start') as HTMLButtonElement | null;
const mediaSearchStopButton = document.getElementById('media-search-stop') as HTMLButtonElement | null;
const mediaSearchOpenButton = document.getElementById('media-search-open') as HTMLButtonElement | null;
const mediaSearchStatus = document.getElementById('media-search-status');
let searchRequest = false;
let searchActive = false;
function renderSearch(response: any): void {
  const job = response?.job;
  searchActive = job?.status === 'running' || response?.busy === true;
  const progress = job && job.via !== 'history' ? `${job.posts}件の投稿を検索しました（${job.pages}ページ）` : '';
  const lines = !job ? [] : job.status === 'found'
    ? [`見つかりました: ${job.query}`, job.via === 'history' ? '記録済みの対応から表示しました（Xへの通信なし）。' : progress, `https://x.com/i/status/${job.postId}`]
    : job.status === 'not-found' ? [`ブックマークの末尾まで検索しましたが見つかりませんでした: ${job.query}`, progress]
    : job.status === 'running' ? [`検索中: ${job.query}`, progress + '…']
    : [`停止: ${job.query}`, progress, job.error ?? ''];
  if (mediaSearchStatus) mediaSearchStatus.textContent = lines.filter(Boolean).join('\n');
  if (mediaSearchStartButton) mediaSearchStartButton.disabled = searchRequest || searchActive;
  if (mediaSearchStopButton) mediaSearchStopButton.disabled = !searchActive;
  if (mediaSearchOpenButton) mediaSearchOpenButton.hidden = job?.status !== 'found';
}
async function searchCommand(message: Record<string, unknown>): Promise<void> {
  searchRequest = true;
  if (mediaSearchStartButton) mediaSearchStartButton.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (!response?.ok) throw new Error(response?.error ?? '応答がありません。');
    searchRequest = false;
    renderSearch(response);
  } catch (error) {
    searchRequest = false;
    renderSearch(await chrome.runtime.sendMessage({ type: 'GET_MEDIA_SEARCH_STATUS' }).catch(() => undefined));
    if (mediaSearchStatus) mediaSearchStatus.textContent = `エラー: ${error instanceof Error ? error.message : String(error)}`;
  }
}
mediaSearchStartButton?.addEventListener('click', () => {
  if (searchRequest || searchActive) return;
  const query = mediaSearchInput?.value.trim() ?? '';
  if (!query) { if (mediaSearchStatus) mediaSearchStatus.textContent = '画像の固有IDを入力してください。'; return; }
  void (async () => {
    const activeTab = await getActiveTab();
    if (!activeTab?.id) { if (mediaSearchStatus) mediaSearchStatus.textContent = '開いているタブを確認できません。'; return; }
    if (mediaSearchStatus) mediaSearchStatus.textContent = '検索を開始しています。必要な場合はブックマークの取得用タブを一時的に開き、通信後に自動で閉じます...';
    await searchCommand({ type: 'START_MEDIA_SEARCH', tabId: activeTab.id, query });
  })();
});
mediaSearchStopButton?.addEventListener('click', () => { void searchCommand({ type: 'STOP_MEDIA_SEARCH' }); });
mediaSearchOpenButton?.addEventListener('click', () => { void searchCommand({ type: 'OPEN_MEDIA_SEARCH_RESULT' }); });
async function refreshSearch(): Promise<void> {
  if (searchRequest) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_MEDIA_SEARCH_STATUS' });
    if (response?.ok) renderSearch(response);
  } catch { /* The next poll retries. */ }
}
void refreshSearch();
setInterval(() => { if (searchActive) void refreshSearch(); }, 1000);

document.getElementById('open-options')?.addEventListener('click', () => {
  void chrome.runtime.openOptionsPage().catch(error => setStatus(`オプションを開けません: ${error instanceof Error ? error.message : String(error)}`));
});

export {};
