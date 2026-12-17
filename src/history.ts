import { Media, isOriginalDownload, isMediaDownload, parseMediaUrl, mediaKey, historyKey } from "./media.js";
import { XSource, xSourceKey, xSourceMetadata, xSourcePair } from './x-source.js';
export type SavedImage = { savedAt: number; quality: "orig" | "best-mp4" | "unknown"; downloadId?: number; url?: string; bitrate?: number; postId?: string };
const HISTORY_PREFIX = "savedImage:";
const MIGRATED = "imageHistoryMigratedV2";
const INDEXED = 'imageHistoryDownloadIndexV1';
// mediaPost:<mediaKey> → post ID, for every file seen in bookmarks or saves.
const POST_INDEX_PREFIX = 'mediaPost:';
const postIndexKey = (media: Media) => POST_INDEX_PREFIX + mediaKey(media);
export class ImageHistory {
  private ready: Promise<void> | undefined;
  private async migrate(): Promise<void> {
    const stored = await chrome.storage.local.get([MIGRATED, "savedMediaMap", "savedMediaKeys"]);
    if (stored[MIGRATED]) return;
    const records: Record<string, SavedImage> = {};
    // Preserve real timestamps. Legacy lists with no timestamp remain unknown,
    // rather than inventing a fresh 180-day confirmation period.
    const old = stored.savedMediaMap;
    if (old && typeof old === "object" && !Array.isArray(old)) for (const [key, timestamp] of Object.entries(old)) {
      const id = key.split("|")[0];
      if (!/^[A-Za-z0-9_-]+$/.test(id) || typeof timestamp !== "number" || !Number.isFinite(timestamp)) continue;
      const recordKey = HISTORY_PREFIX + id;
      if (!records[recordKey] || records[recordKey].savedAt < timestamp) records[recordKey] = { savedAt: timestamp, quality: "unknown" };
    }
    if (Array.isArray(stored.savedMediaKeys)) for (const key of stored.savedMediaKeys) {
      if (typeof key !== "string") continue;
      const id = key.split("|")[0];
      if (/^[A-Za-z0-9_-]+$/.test(id) && !records[HISTORY_PREFIX + id]) records[HISTORY_PREFIX + id] = { savedAt: 0, quality: "unknown" };
    }
    // Do not overwrite a newer per-image record if migration was interrupted.
    const current = Object.keys(records).length ? await chrome.storage.local.get(Object.keys(records)) : {};
    for (const key of Object.keys(records)) if (current[key]) delete records[key];
    await chrome.storage.local.set({ ...records, [MIGRATED]: true });
    await chrome.storage.local.remove(["savedMediaMap", "savedMediaKeys"]);
  }
  private async ensure(): Promise<void> {
    if (!this.ready) this.ready = (async () => {
      await this.migrate();
      // Read only the flag; saved ID records grow without limit.
      if ((await chrome.storage.local.get(INDEXED))[INDEXED]) return;
      // Import verifiable past original downloads once, even if Chrome's file
      // has since moved. The durable image ID records are authoritative after that.
      let items: chrome.downloads.DownloadItem[];
      try { items = await chrome.downloads.search({ urlRegex: '^https://pbs\\.twimg\\.com/media/', state: 'complete', limit: 0 }); }
      catch { return; } // Known ID records remain usable if Chrome history is unavailable.
      const originals = items.flatMap(item => {
        const media = parseMediaUrl(item.url);
        return media && isOriginalDownload({ ...item, exists: true }, media.mediaId) ? [{ item, key: HISTORY_PREFIX + media.mediaId }] : [];
      });
      const stored = originals.length ? await chrome.storage.local.get([...new Set(originals.map(row => row.key))]) as Record<string, any> : {};
      const rows: Record<string, SavedImage | boolean> = {};
      for (const { item, key } of originals) {
        if (stored[key]?.quality === 'orig') continue;
        const date = Date.parse(item.startTime);
        rows[key] = { savedAt: Number.isFinite(date) && date > 0 ? date : Date.now(), quality: 'orig', downloadId: item.id, url: item.url };
      }
      await chrome.storage.local.set({ ...rows, [INDEXED]: true });
    })().catch(error => { this.ready = undefined; throw error; });
    await this.ready;
  }
  async confirmedMany(media: Media[]): Promise<Map<string, number | null>> {
    const result = new Map<string, number | null>();
    let stored: Record<string, any>;
    try { await this.ensure(); stored = await chrome.storage.local.get(media.map(historyKey)); }
    catch { return new Map(media.map(m => [mediaKey(m), null])); }
    await Promise.all(media.map(async m => {
      let confirmed: number | null = null;
      const key = historyKey(m);
      const record = stored[key] as SavedImage | undefined;
      try {
        if (record && Number.isFinite(record.savedAt) && record.savedAt > 0 && record.savedAt <= Date.now()) {
          if (record.quality === (m.kind === 'video' ? 'best-mp4' : 'orig')) {
            confirmed = record.downloadId ?? 0;
          } else if (record.quality === "unknown" && m.kind !== 'video') {
            // Old records can contain large fallbacks. Verify an original;
            // an unknown or unreadable record is never a reason to skip.
            const items = await chrome.downloads.search({ urlRegex: `/media/${m.mediaId}(?:[?.:])`, limit: 0 });
            const item = items.find(item => isOriginalDownload({ ...item, exists: true }, m.mediaId));
            if (item) {
              confirmed = item.id;
              await chrome.storage.local.set({ [key]: { ...record, quality: "orig", downloadId: item.id, url: item.url } });
            }
          }
        }
      } catch { confirmed = null; }
      result.set(mediaKey(m), confirmed);
    }));
    return result;
  }
  async record(media: Media, downloadId: number): Promise<void> {
    await this.ensure();
    const [item] = await chrome.downloads.search({ id: downloadId });
    if (!isMediaDownload(item, media)) throw new Error("保存ファイルの完了・形式・存在を確認できません。");
    await chrome.storage.local.set({ [historyKey(media)]: {
      savedAt: Date.now(), quality: media.kind === 'video' ? 'best-mp4' : 'orig', downloadId, url: item.url, ...(media.kind === 'video' ? { bitrate: media.bitrate } : {}),
      ...(media.postId ? { postId: media.postId } : {}),
    } satisfies SavedImage });
  }
  // Index every file seen with its post, and add the post to saved records that lack it.
  // The index is a lookup for search only; it never creates a saved state.
  async rememberPosts(media: Media[], imageSources: XSource[] = []): Promise<void> {
    const known = media.filter(m => m.postId && /^\d+$/.test(m.postId));
    if (!known.length && !imageSources.length) return;
    await this.ensure();
    const stored = await chrome.storage.local.get([...known.map(historyKey), ...known.map(postIndexKey)]) as Record<string, any>;
    const rows: Record<string, SavedImage | string | Partial<XSource & { verified: true }>> = {};
    const sources: XSource[] = [];
    for (const m of known) {
      const record = stored[historyKey(m)] as SavedImage | undefined;
      if (record && !record.postId) rows[historyKey(m)] = { ...record, postId: m.postId };
      if (stored[postIndexKey(m)] !== m.postId) rows[postIndexKey(m)] = m.postId!;
      if (!m.kind) {
        for (const id of [stored[postIndexKey(m)], record?.postId, m.postId]) {
          const pair = xSourcePair(m.mediaId, id);
          if (pair) sources.push(pair);
        }
      }
    }
    const pairs = [...sources, ...imageSources];
    const verified = new Set(imageSources.map(xSourceKey));
    const oldSources = pairs.length ? await chrome.storage.local.get([...new Set(pairs.map(xSourceKey))]) : {};
    for (const pair of pairs) {
      const key = xSourceKey(pair);
      rows[key] = {
        ...xSourceMetadata(oldSources[key]), ...rows[key] as Partial<XSource>, ...xSourceMetadata(pair),
        ...(verified.has(key) || (oldSources[key] as { verified?: boolean } | undefined)?.verified === true ? { verified: true } : {}),
      };
    }
    if (Object.keys(rows).length) await chrome.storage.local.set(rows);
  }
  async postOf(mediaId: string): Promise<string | undefined> {
    await this.ensure();
    const records = [HISTORY_PREFIX + mediaId, 'savedVideo:' + mediaId];
    const index = [POST_INDEX_PREFIX + mediaId, POST_INDEX_PREFIX + 'video:' + mediaId];
    const stored = await chrome.storage.local.get([...records, ...index]) as Record<string, any>;
    return [...records.map(key => stored[key]?.postId), ...index.map(key => stored[key])].find(id => typeof id === 'string' && /^\d+$/.test(id));
  }
  async clear(): Promise<number> {
    await this.ensure();
    const stored = await chrome.storage.local.get(null);
    const keys = Object.keys(stored).filter(key => key.startsWith(HISTORY_PREFIX) || key.startsWith('savedVideo:'));
    if (keys.length) await chrome.storage.local.remove(keys);
    return keys.length;
  }
}
// One instance per worker, so the one-time import check is not repeated per local save.
export const sharedHistory = new ImageHistory();
