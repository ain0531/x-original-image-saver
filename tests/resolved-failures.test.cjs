const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { harness, page } = require('./harness.cjs');
const fixture = require('./fixtures/bookmarks-x-web-dec17.cjs');

const entry = '未対応の投稿項目: tweet-101';
const quote = '投稿 101: 引用投稿の画像を確認できません。';
const start = (h, maxRounds = 1) => h.request({ type: 'SAVE_ALL_VISIBLE_IMAGES', tabId: 1, scrollSettings: { maxRounds } });

test('an existing file tied to the parent proves neither the complete entry nor its quote', async () => {
  const h = harness();
  h.pages.push(page(['start']));
  await start(h); await h.done();
  h.store.imageSaveJob.issues = [entry, quote];
  h.store['savedImage:one'] = { savedAt: Date.now(), quality: 'orig', postId: '101' };
  const restarted = harness(h.store);
  assert.deepEqual(Array.from((await restarted.done()).job.issues), [entry, quote]);
  assert.equal(restarted.directRequests.length + restarted.calls.length, 0);
});

test('entry and quote failures resolve separately only after the exact files are saved', async () => {
  const prior = harness();
  prior.pages.push(page(['old']));
  await start(prior); await prior.done();
  prior.store.imageSaveJob.issues = [entry, quote];
  const h = harness(prior.store);
  const download = h.chrome.downloads.download;
  h.chrome.downloads.download = async options => {
    if (options.url.includes('sample-quote')) throw new Error('SERVER_BAD_CONTENT');
    return download(options);
  };
  h.pages.push(fixture.first);
  await start(h);
  const result = await h.done();
  assert.deepEqual(Array.from(result.job.issues), [quote]);
  assert.equal(result.job.resolvedSummary.count, 1);
  assert.equal(result.stats.failed, 1);
  assert.equal(result.job.filesPending, 1);
});

test('cross-job evidence is scoped and a storage failure cannot remove the warning or the audit', async () => {
  const prior = harness();
  prior.pages.push(page(['old']));
  await start(prior); await prior.done();
  const old = prior.store.imageSaveJob;
  old.issues = [entry, quote];
  const h = harness(prior.store);
  assert.equal((await h.done()).job.issues.length, 2);
  const sibling = require('node:vm').runInContext("new SaveJobs('peerJob', 'peerTask:')", h.context);
  h.store.peerJob = { ...old, id: 'peer', issues: [] };
  h.pages.push(fixture.first);
  await sibling.command({ type: 'SAVE_ALL_VISIBLE_IMAGES', tabId: 1, scrollSettings: { maxRounds: 1 } });
  await sibling.finish();
  const other = harness({ ...h.store, imageSaveJob: { ...old, scope: 'another-account' } });
  assert.equal((await other.done()).job.issues.length, 2);
  const recovered = harness(h.store), set = recovered.chrome.storage.local.set;
  recovered.chrome.storage.local.set = async rows => {
    if (rows['imageSaveResolvedLog:' + old.id]) throw new Error('disk');
    return set(rows);
  };
  assert.equal((await recovered.done()).job.issues.length, 2);
  assert.equal(recovered.store['imageSaveResolvedLog:' + old.id], undefined);
  recovered.chrome.storage.local.set = set;
  const [a,b] = await Promise.all([recovered.done(), recovered.done()]);
  assert.equal(a.job.issues.length + b.job.issues.length, 0);
  assert.equal(recovered.store['imageSaveResolvedLog:' + old.id].length, 2);
  const recurrence = structuredClone(fixture.first);
  delete recurrence.data.bookmark_timeline_v2.timeline.instructions[0].entries[0].content.itemContent.tweet_results.result.quoted_tweet_results.result;
  const again = require('node:vm').runInContext("new SaveJobs('peerJob', 'peerTask:')", recovered.context);
  recovered.pages.push(recurrence);
  await again.command({ type: 'SAVE_ALL_VISIBLE_IMAGES', tabId: 1, scrollSettings: { maxRounds: 1 } });
  await again.finish();
  assert.deepEqual(Array.from((await recovered.done()).job.issues), [quote]);
});

test('a later quote warning invalidates only quote evidence', async () => {
  const h = harness();
  h.pages.push(page(['start']));
  await start(h); await h.done();
  h.store.imageSaveJob.issues = [entry, quote];
  const resume = harness(h.store);
  resume.pages.push(fixture.first);
  await start(resume); await resume.done();
  const pageWithMissingQuote = structuredClone(fixture.second);
  const item = pageWithMissingQuote.data.bookmark_timeline_v2.timeline.instructions[0].entries[0];
  const original = fixture.first.data.bookmark_timeline_v2.timeline.instructions[0].entries[0];
  Object.assign(item, structuredClone(original));
  delete item.content.itemContent.tweet_results.result.quoted_tweet_results.result;
  resume.pages.push(pageWithMissingQuote);
  await resume.request({ type: 'RESUME_SAVE' });
  const result = await resume.done();
  assert.deepEqual(Array.from(result.job.issues), [quote]);
  assert.deepEqual(Array.from((await harness(resume.store).done()).job.issues), [quote]);
});

test('legacy migration verifies the scope, complete cursor chain and review before atomically cleaning once', async () => {
  const h = harness();
  h.pages.push(page(['start']));
  await start(h); await h.done();
  const old = h.store.imageSaveJob;
  old.issues = [entry, quote, '未対応のタイムライン命令: undefined'];
  const source = { ...old, id: 'verified', coverage: { fromHead: true, chainIntact: true, structureComplete: true, posts: 1 },
    timelineEnded: true, endedBy: 'timeline-end', issues: [quote], resolvedNotes: ['未対応のタイムライン命令: undefined（発生元は未特定）'] };
  const review = { targetJobId: old.id, sourceKey: 'testSource', taskPrefix: 'testTasks:', reportKey: 'testReport',
    reviewedIssueDigest: createHash('sha256').update(old.issues.join('\n')).digest('hex'), success: [entry] };
  const seed = { ...h.store, testSource: source, testSourceArchive: { job: old }, testReport: { rounds: 1, reason: 'timeline-end', originalUnchanged: true, stats: { total: 0, success: 0, skipped: 0, failed: 0 } },
    bookmarkLegacyVerifiedIssueAudit: review, 'testSource:page:verified:1': { postIds: ['101'] } };
  for (const broken of [
    { ...seed, 'testSource:page:verified:1': undefined },
    { ...seed, testSource: { ...source, scope: 'other' } },
    { ...seed, testSource: { ...source, issues: [entry, quote] } },
  ]) assert.ok((await harness(broken).done()).job.issues.includes(entry));
  const migrated = harness(seed);
  const first = await migrated.done();
  assert.deepEqual(Array.from(first.job.issues), [quote]);
  assert.equal(first.job.resolvedSummary.count, 1);
  const again = harness(migrated.store);
  assert.deepEqual(Array.from((await again.done()).job.issues), [quote]);
  assert.equal(again.store['imageSaveResolvedLog:' + old.id].length, 2);
  assert.deepEqual(again.store['savedImage:start'], h.store['savedImage:start']);
});
