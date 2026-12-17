import type { BookmarkPage } from './bookmarks.js';
import type { Job, Task } from './jobs.js';

export type BookmarkProof = { kind: 'entry' | 'quote'; postId: string; mediaKeys: string[]; quotePostId?: string };
type Proof = BookmarkProof & { jobId: string; at: number; taskPrefix: string };
type Observation = { at: number; proof?: Proof; issue?: string };
type State = { byIssue: Record<string, Observation>; legacyUnknown?: boolean; coverage?: { at: number; jobId: string; jobKey: string; rounds: number; absent: string[]; noUnknown: boolean } };
export type AuditRow = { issue: string; kind: string; jobId: string; evidenceAt: number; at: number };
export const LEGACY_AUDIT_KEY = 'bookmarkLegacyVerifiedIssueAudit';
type LegacyReceipt = { targetJobId: string; sourceKey: string; taskPrefix: string; reportKey: string; reviewedIssueDigest: string; success: string[] };
const UNKNOWN = '未対応のタイムライン命令: undefined';
const stateKey = (scope: string) => 'bookmarkIssueEvidence:' + scope;
export const bookmarkJob = (job: Job | undefined): job is Job => job?.source === 'direct' || job?.source === 'network';

function classify(text: string): { kind: 'entry' | 'quote'; id: string } | undefined {
  const entry = /^未対応の投稿項目: tweet-(\d+)$/.exec(text);
  if (entry) return { kind: 'entry', id: entry[1] };
  const post = /^投稿 (\d+): (.+)$/.exec(text);
  if (!post) return;
  if (post[2] === '引用投稿の画像を確認できません。') return { kind: 'quote', id: post[1] };
  if (/^(全画像|読み込まれていない画像|非表示の画像|動画の全データ|投稿データが欠落|非公開・削除・取得不能)/.test(post[2])) return { kind: 'entry', id: post[1] };
}

export function issueLock<T>(scope: string, fn: () => Promise<T>): Promise<T> {
  return navigator.locks.request(stateKey(scope), fn);
}
async function read(scope: string): Promise<State> {
  const key = stateKey(scope);
  return (await chrome.storage.local.get(key))[key] as State ?? { byIssue: {} };
}
const slot = (kind: string, id: string) => kind + ':' + id;
function tick(state: State): number {
  return Object.values(state.byIssue).reduce((at, item) => Math.max(at, item.at + 1), Math.max(Date.now(), (state.coverage?.at ?? 0) + 1));
}
export async function observeIssues(job: Job, page: Pick<BookmarkPage, 'proofs' | 'issues' | 'unavailable' | 'bookmarkStructureComplete'>, taskPrefix: string): Promise<void> {
  await issueLock(job.scope, async () => {
    const state = await read(job.scope), at = tick(state);
    let changed = false;
    if (job.issues.includes(UNKNOWN) && !state.legacyUnknown) { state.legacyUnknown = true; changed = true; }
    for (const issue of job.issues) {
      const item = classify(issue);
      if (item && !state.byIssue[slot(item.kind, item.id)]) {
        state.byIssue[slot(item.kind, item.id)] = { at: 0 }; changed = true;
      }
    }
    if (page.bookmarkStructureComplete) for (const proof of page.proofs ?? []) {
      const k = slot(proof.kind, proof.postId);
      if (state.byIssue[k]) {
        state.byIssue[k] = { at, proof: { ...proof, at, jobId: job.id, taskPrefix } }; changed = true;
      }
    }
    for (const issue of page.issues) {
      const item = classify(issue);
      if (item) { state.byIssue[slot(item.kind, item.id)] = { at, issue }; changed = true; }
      (job.issueSeenAt ??= {})[issue] = at;
    }
    for (const row of page.unavailable ?? []) {
      const k = slot(row.kind === 'post' ? 'entry' : 'quote', row.postId);
      if (state.byIssue[k]) { state.byIssue[k] = { at }; changed = true; }
    }
    if (changed) await chrome.storage.local.set({ [stateKey(job.scope)]: state });
  });
}

export async function recordIssueCoverage(job: Job, jobKey: string, seen: Set<string>): Promise<void> {
  await issueLock(job.scope, async () => {
    const state = await read(job.scope);
    if (!job.coverage?.completedAt || state.coverage?.jobId === job.id || (state.coverage?.at ?? 0) > job.coverage.completedAt) return;
    const absent = [...new Set(Object.keys(state.byIssue).map(key => key.split(':')[1]))].filter(id => !seen.has(id));
    state.coverage = { jobKey, jobId: job.id, rounds: job.rounds, absent, at: job.coverage.completedAt,
      noUnknown: state.legacyUnknown === true && !job.issues.some(issue => issue.startsWith('未対応のタイムライン命令:') && issue !== UNKNOWN) };
    await chrome.storage.local.set({ [stateKey(job.scope)]: state });
  });
}

async function digestWarnings(lines: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('\n')));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

// Older jobs lack per-post file sets. Only a recorded per-warning review may
// attest success for that legacy run, and only when its saved ledger still agrees.
export async function legacyIssueAudit(job: Job): Promise<{ next: Job; audit: AuditRow[]; marker: string } | undefined> {
  const marker = 'bookmarkLegacyIssueMigrated:' + job.id;
  const values = await chrome.storage.local.get([marker, LEGACY_AUDIT_KEY]);
  const receipt = values[LEGACY_AUDIT_KEY] as LegacyReceipt | undefined;
  if (values[marker] || receipt?.targetJobId !== job.id || !Array.isArray(receipt.success) ||
      !receipt.sourceKey || !receipt.reportKey || !receipt.taskPrefix || !/^\w[\w:-]*$/.test(receipt.sourceKey) ||
      /^(imageSaveJob|localSaveJob:)/.test(receipt.sourceKey)) return;
  const raw = await chrome.storage.local.get([receipt.sourceKey, receipt.sourceKey + 'Archive', receipt.reportKey]);
  const source = raw[receipt.sourceKey] as Job | undefined;
  const seed = (raw[receipt.sourceKey + 'Archive'] as { job?: Job } | undefined)?.job;
  const report = raw[receipt.reportKey] as { rounds?: number; reason?: string; originalUnchanged?: boolean; stats?: Record<string, number> } | undefined;
  if (!bookmarkJob(source) || source.scope !== job.scope || source.id === job.id || !source.timelineEnded ||
      source.endedBy !== 'timeline-end' || !source.coverage?.fromHead || !source.coverage.chainIntact || !source.coverage.structureComplete ||
      !Number.isInteger(source.rounds) || source.rounds < 1 || source.rounds > 100000 ||
      seed?.scope !== job.scope || !Array.isArray(seed.issues) ||
      await digestWarnings(seed.issues) !== receipt.reviewedIssueDigest ||
      report?.rounds !== source.rounds || report.reason !== 'timeline-end' || !report.originalUnchanged || !report.stats) return;
  const keys = Array.from({ length: source.rounds }, (_, i) => receipt.sourceKey + ':page:' + source.id + ':' + (i + 1));
  const rows = await chrome.storage.local.get(keys);
  const seen = new Set<string>(), uncertain = new Set<string>(), cursors = new Set<string>();
  let cursor: string | undefined;
  for (let i = 0; i < keys.length; i++) {
    const row = rows[keys[i]] as { previousCursor?: string; cursor?: string; postIds?: string[]; unconfirmedPostIds?: string[] } | undefined;
    if (!row || row.previousCursor !== cursor || !Array.isArray(row.postIds) || row.postIds.some(id => !/^\d+$/.test(id)) ||
        (i + 1 < keys.length ? !row.cursor || cursors.has(row.cursor) : !!row.cursor)) return;
    cursor = row.cursor;
    if (cursor) cursors.add(cursor);
    for (const id of row.postIds) seen.add(id);
    for (const id of row.unconfirmedPostIds ?? []) uncertain.add(id);
  }
  if (seen.size !== source.coverage.posts || cursor !== source.cursor ||
      !chrome.storage.local.getKeys) return;
  const prefix = receipt.taskPrefix + source.id + ':';
  const taskKeys = (await chrome.storage.local.getKeys()).filter(key => key.startsWith(prefix));
  if (taskKeys.length !== report.stats.total) return;
  const tasks = await chrome.storage.local.get(taskKeys);
  const counts = { saved: 0, skipped: 0, failed: 0 };
  const failedPosts = new Set<string>();
  for (const key of taskKeys) {
    const task = tasks[key] as Task;
    if (!task?.media || !['saved', 'skipped', 'failed'].includes(task.state)) return;
    counts[task.state as keyof typeof counts]++;
    if (task.state === 'failed' && task.media.postId) failedPosts.add(task.media.postId);
  }
  if (counts.saved !== report.stats.success || counts.skipped !== report.stats.skipped || counts.failed !== report.stats.failed ||
      (report.stats.pending ?? 0) !== 0 || (report.stats.canceled ?? 0) !== 0) return;
  const historical = new Set(seed.issues), successful = new Set(receipt.success);
  if (successful.size !== receipt.success.length || receipt.success.some(issue => !historical.has(issue) || !classify(issue))) return;
  const next = structuredClone(job), audit: AuditRow[] = [], at = Date.now();
  const unresolved = new Set(source.issues), missing = new Set(source.notListed);
  const blocked = new Set((source.unavailable ?? []).map(row => slot(row.kind === 'post' ? 'entry' : 'quote', row.postId)));
  next.issues = job.issues.filter(issue => {
    if (!historical.has(issue) || job.issueSeenAt?.[issue] || unresolved.has(issue)) return true;
    const item = classify(issue);
    let kind: string;
    if (item && successful.has(issue) && seen.has(item.id) && !uncertain.has(item.id) && !missing.has(issue) &&
        !blocked.has(slot(item.kind, item.id)) && !failedPosts.has(item.id)) kind = item.kind;
    else if (item && missing.has(issue) && !seen.has(item.id) && !uncertain.has(item.id)) {
      kind = 'not-listed'; next.notListed = [...new Set([...(next.notListed ?? []), issue])];
    } else if (issue === UNKNOWN && source.resolvedNotes?.some(note => note.startsWith(UNKNOWN) && note.includes('発生元は未特定')) &&
      !source.issues.some(text => text.startsWith('未対応のタイムライン命令:'))) {
      kind = 'note'; next.resolvedNotes = [...new Set([...(next.resolvedNotes ?? []), UNKNOWN + '（全範囲で再発なし、発生元は未特定）'])];
    } else return true;
    audit.push({ issue, kind, jobId: source.id, evidenceAt: at, at });
    return false;
  });
  return { next, audit, marker };
}

async function filesComplete(proof: Proof, tasks: ReadonlyMap<string, Task>): Promise<boolean> {
  if (proof.mediaKeys.some(key => tasks.has(key) && !['saved', 'skipped'].includes(tasks.get(key)!.state))) return false;
  const keys = proof.mediaKeys.flatMap(key => [proof.taskPrefix + proof.jobId + ':' + key,
    key.startsWith('video:') ? 'savedVideo:' + key.slice(6) : 'savedImage:' + key]);
  const rows = await chrome.storage.local.get(keys);
  return proof.mediaKeys.every((key, i) => {
    const task = rows[keys[2 * i]] as Task | undefined;
    if (task && !['saved', 'skipped'].includes(task.state)) return false;
    const record = rows[keys[2 * i + 1]] as { quality?: string; savedAt?: number } | undefined;
    return !!record?.savedAt && record.savedAt <= Date.now() && record.quality === (key.startsWith('video:') ? 'best-mp4' : 'orig');
  });
}

// Called inside the scope lock. Write the audit and job together before making
// the result visible. The caller retains the old job if storage rejects either.
export async function reconcileIssueEvidence(job: Job, tasks: ReadonlyMap<string, Task>, previous: AuditRow[]): Promise<{ next: Job; audit: AuditRow[] }> {
  const state = await read(job.scope), next = structuredClone(job), audit: AuditRow[] = [];
  let indexed = false;
  for (const issue of job.issues) {
    const item = classify(issue);
    const key = item && slot(item.kind, item.id);
    if (key && !state.byIssue[key]) { state.byIssue[key] = { at: job.issueSeenAt?.[issue] ?? 0 }; indexed = true; }
    if (issue === UNKNOWN && !state.legacyUnknown) { state.legacyUnknown = true; indexed = true; }
  }
  if (indexed) await chrome.storage.local.set({ [stateKey(job.scope)]: state });
  const currentIssues = new Set(job.issues);
  for (const row of previous) {
    const item = classify(row.issue), seen = item && state.byIssue[slot(item.kind, item.id)];
    if (seen?.issue && seen.at > row.evidenceAt && !currentIssues.has(seen.issue)) {
      currentIssues.add(seen.issue);
      (next.issueSeenAt ??= {})[seen.issue] = seen.at;
      next.notListed = next.notListed?.filter(issue => issue !== row.issue);
    }
  }
  const retained: string[] = [];
  let pending = 0;
  for (const issue of currentIssues) {
    const item = classify(issue), observed = next.issueSeenAt?.[issue] ?? 0;
    const proof = item && state.byIssue[slot(item.kind, item.id)]?.proof;
    const coverage = state.coverage;
    if (proof && proof.at > observed) {
      if (await filesComplete(proof, tasks)) {
        audit.push({ issue, kind: proof.kind, jobId: proof.jobId, evidenceAt: proof.at, at: Date.now() });
        continue;
      }
      pending++;
    }
    if (coverage && coverage.at > observed) {
      if (issue === UNKNOWN && coverage.noUnknown && !job.issues.some(text => text.startsWith(UNKNOWN + '（'))) {
        next.resolvedNotes = [...new Set([...(next.resolvedNotes ?? []), UNKNOWN + '（全範囲で再発なし、発生元は未特定）'])];
        audit.push({ issue, kind: 'note', jobId: coverage.jobId, evidenceAt: coverage.at, at: Date.now() });
        continue;
      }
      if (item && coverage.absent.includes(item.id) && !proof && (state.byIssue[slot(item.kind, item.id)]?.at ?? 0) < coverage.at) {
        next.notListed = [...new Set([...(next.notListed ?? []), issue])];
        audit.push({ issue, kind: 'not-listed', jobId: coverage.jobId, evidenceAt: coverage.at, at: Date.now() });
        continue;
      }
    }
    retained.push(issue);
  }
  next.issues = retained;
  next.filesPending = pending || undefined;
  return { next, audit };
}
