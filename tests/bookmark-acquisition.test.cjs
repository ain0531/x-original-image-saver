const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, page, nativeBootstrap } = require('./harness.cjs');
const { first, second } = require('./fixtures/bookmarks-x-web-dec17.cjs');
const terminal = require('./fixtures/bookmarks-x-web-dec17-tail.cjs');

const start = (h, maxRounds) => h.request({ type: 'SAVE_ALL_VISIBLE_IMAGES', tabId: 1, scrollSettings: { maxRounds } });
const resume = h => h.request({ type: 'RESUME_SAVE' });
const instructions = data => data.data.bookmark_timeline_v2.timeline.instructions;

test('the observed x-web cursor-only end requires the stop flag and the requested cursor', () => {
  const { context } = harness();
  const parse = (body, cursor) => context.parseBookmarkPage(body, cursor);
  const finished = parse(terminal, 'sample-next');
  assert.equal(finished.ended, true);
  assert.equal(finished.cursor, undefined);
  assert.equal(parse(terminal, 'earlier').ended, false);
  assert.equal(parse(terminal).ended, false);
  const wrongFlag = structuredClone(terminal);
  instructions(wrongFlag)[0].entries[1].content.stop_on_empty_response = false;
  assert.equal(parse(wrongFlag, 'sample-next').ended, false);
  const mixed = structuredClone(terminal);
  instructions(mixed)[0].entries.unshift(instructions(first)[0].entries[0]);
  assert.equal(parse(mixed, 'sample-next').ended, false);
});

test('an intact saved ledger can recover the prior false duplicate stop with the observed X end', async () => {
  const before = harness();
  before.pages.push(first);
  await start(before, 1);
  await before.done();
  const job = before.store.imageSaveJob;
  job.status = 'paused';
  job.endedBy = '同じ取得位置が返されました。末尾とは判定せず停止しました。';
  job.coverage.chainIntact = false;
  job.issues = ['未対応の投稿項目: tweet-333'];
  const recovered = harness(before.store);
  recovered.pages.push(terminal);
  await resume(recovered);
  const result = await recovered.done();
  assert.equal(result.job.endedBy, 'timeline-end');
  assert.equal(result.job.coverage.chainIntact, true);
  assert.deepEqual(Array.from(result.job.notListed), ['未対応の投稿項目: tweet-333']);
  assert.equal(result.job.status, 'review');
});

test('explicit unavailable entries alone keep the completed acquisition in review', async () => {
  const h = harness();
  const sample = structuredClone(first);
  instructions(sample)[0].entries[0].content.itemContent.tweet_results.result.quoted_tweet_results.result = { __typename: 'TweetTombstone' };
  h.pages.push(sample, terminal);
  await start(h, 20);
  const result = await h.done();
  assert.equal(result.job.endedBy, 'timeline-end');
  assert.equal(result.job.issues.length, 0);
  assert.equal(result.job.unavailable.length, 1);
  assert.equal(result.job.status, 'review');
});

test('only matched top-level tweet entries count as observed bookmarks', () => {
  const { context } = harness();
  const sample = structuredClone(first);
  const rows = instructions(sample)[0].entries;
  const related = structuredClone(rows[0]);
  related.entry_id = 'related-301';
  related.content.itemContent.tweet_results.result = { rest_id: '301', legacy: {} };
  const child = structuredClone(related);
  child.entry_id = 'tweet-301';
  const tombstone = structuredClone(related);
  tombstone.entry_id = 'tweet-302';
  tombstone.content.itemContent.tweet_results.result = { __typename: 'TweetUnavailable' };
  rows.push(related, { entry_id: 'module-sample', content: { items: [child] } }, tombstone);
  const result = context.parseBookmarkPage(sample);
  assert.deepEqual(Array.from(result.seenBookmarkPostIds), ['101']);
  assert.deepEqual(Array.from(result.unconfirmedBookmarkPostIds), ['302']);
  assert.equal(result.unavailable.some(row => row.postId === '302'), true);
});

test('a bookmark with unconfirmed identity is neither counted nor classified as absent after resume', async () => {
  const old = harness();
  old.pages.push(page(['old-file']));
  await start(old, 1); await old.done();
  const warning = '投稿 101: 引用投稿の画像を確認できません。';
  old.store.imageSaveJob.issues = [warning];
  const sample = structuredClone(first);
  instructions(sample)[0].entries[0].content.itemContent.tweet_results.result = { __typename: 'TweetTombstone' };
  const h = harness(old.store);
  h.pages.push(sample);
  await start(h, 1); await h.done();
  const resumed = harness(h.store);
  resumed.pages.push(terminal);
  await resume(resumed);
  const result = await resumed.done();
  assert.equal(result.job.endedBy, 'timeline-end');
  assert.equal(result.job.coverage.posts, 0);
  assert.equal(result.job.notListed.length, 0);
  assert.ok(result.job.issues.includes(warning));
});

test('default bookmark timing excludes pacing but charges active acquisition time', async () => {
  // The first response is already validated and cached when the timed run starts.
  for (const [perPage, expectedPages] of [[1200, 20], [2000, 16]]) {
    const h = harness();
    let elapsed = 0;
    h.context.performance = { now: () => elapsed };
    h.context.Date = class extends Date { static now() { return 1_800_000_000_000 + elapsed; } };
    const timer = h.context.setTimeout;
    h.context.setTimeout = (fn, ms, ...args) => {
      if (ms === 1000) elapsed += ms;
      return timer(fn, ms, ...args);
    };
    const upstream = h.context.fetch;
    h.context.fetch = async (url, init) => {
      if (url.includes('/graphql/')) elapsed += perPage;
      return upstream(url, init);
    };
    for (let i = 1; i <= 21; i++) h.pages.push(page([], 'cursor-' + i));
    await start(h);
    const result = await h.done();
    assert.equal(result.job.rounds, expectedPages);
    assert.equal(result.job.endedBy, expectedPages === 20 ? 'max-rounds' : 'max-time');
    assert.equal(h.pageWaits.length, expectedPages - 1);
  }
});

test('a cold bookmark resume learns the native route without adding its bootstrap head to the job', async () => {
  const before = harness();
  before.pages.push(first);
  await start(before, 1);
  await before.done();
  const h = harness(before.store);
  nativeBootstrap(h, page(['BOOTSTRAP_ONLY']));
  const upstream = h.context.fetch;
  h.context.fetch = async (raw, init) => raw.startsWith('https://abs.twimg.com/')
    ? { ok: true, text: async () => '' } : upstream(raw, init);
  h.pages.push(terminal);
  await resume(h);
  const finished = await h.done();
  assert.equal(finished.job.endedBy, 'timeline-end');
  assert.equal(h.createdTabs.length, 1);
  assert.equal(h.removedTabs.length, 1);
  assert.equal(h.calls.length, 0);
  assert.equal(finished.job.rounds, 2);
});

test('logs keys only for unidentified commands and requires explicit evidence of unavailable quotes', () => {
  const { context } = harness();
  const sample = structuredClone(first);
  instructions(sample).push({ direction: 'never-log-this', entries: [] });
  const parent = instructions(sample)[0].entries[0].content.itemContent.tweet_results.result;
  delete parent.quoted_tweet_results.result;
  let parsed = context.parseBookmarkPage(sample);
  assert.ok(parsed.issues.some(line => line.includes('キー: direction,entries')));
  assert.equal(parsed.issues.some(line => line.includes('never-log-this')), false);
  assert.ok(parsed.issues.includes('投稿 101: 引用投稿の画像を確認できません。'));
  assert.equal(parsed.unavailable.length, 0);
  parent.quoted_tweet_results.result = { __typename: 'TweetTombstone' };
  parsed = context.parseBookmarkPage(sample);
  assert.deepEqual(Array.from(parsed.unavailable, item => [item.postId, item.kind, item.evidence]), [['101', 'quote', 'TweetTombstone']]);
  assert.deepEqual(Array.from(parsed.seenBookmarkPostIds), ['101']);
});

test('full acquisition survives resume, archives the predecessor, and separates absence from unresolved', async () => {
  const predecessor = harness();
  predecessor.pages.push(page(['sample-a']));
  await start(predecessor, 1);
  await predecessor.done();
  const old = predecessor.store.imageSaveJob;
  const missing = '未対応の投稿項目: tweet-333';
  const oldUnknown = '未対応のタイムライン命令: undefined';
  old.issues = ['未対応の投稿項目: tweet-101', missing, oldUnknown];
  const h = harness(predecessor.store);
  h.pages.push(first);
  await start(h, 1);
  let result = await h.done();
  assert.deepEqual(Array.from(result.job.issues), [missing, oldUnknown]);
  assert.equal(result.job.notListed, undefined);
  assert.equal(result.stats.skipped, 1);
  assert.equal(h.store.imageSaveJobArchive.job.id, old.id);
  assert.equal(h.store.imageSaveJobArchive.taskStates.saved, 1);
  assert.equal(h.store[`imageSaveTask:${old.id}:sample-a`].state, 'saved');
  const recovered = harness(h.store);
  recovered.pages.push(second);
  assert.equal((await resume(recovered)).ok, true);
  result = await recovered.done();
  assert.equal(result.job.endedBy, 'timeline-end');
  assert.equal(result.job.coverage.chainIntact, true);
  assert.deepEqual(Array.from(result.job.notListed), [missing]);
  assert.match(result.job.resolvedNotes[0], /発生元は未特定/);
  assert.equal(result.job.issues.length, 0);
  assert.equal(result.stats.skipped, 1);
});

test('a non-adjacent repeated bookmark cursor stops and preserves permanent history', async () => {
  const h = harness();
  h.pages.push(page(['A'], 'one'), page(['B'], 'two'), page(['C'], 'one'), page(['D']));
  await start(h, 12);
  const result = await h.done();
  assert.equal(result.job.status, 'paused');
  assert.equal(result.job.cursor, 'two');
  assert.equal(result.job.rounds, 2);
  assert.equal(result.job.coverage.chainIntact, false);
  assert.equal(h.pages.length, 1);
  assert.ok(h.store['savedImage:A']);
});

test('429 preserves the cursor and queue, records the reset, and blocks early resume', async () => {
  const h = harness();
  h.pages.push(page(['A'], 'next'));
  const upstream = h.context.fetch;
  const reset = Math.floor(Date.now() / 1000) + 120;
  let limitedRequests = 0;
  h.context.fetch = async (raw, init) => {
    if (raw.includes('/graphql/') && JSON.parse(new URL(raw).searchParams.get('variables')).cursor === 'next') {
      limitedRequests++;
      return { ok: false, status: 429, headers: new Headers({ 'x-rate-limit-reset': String(reset) }) };
    }
    return upstream(raw, init);
  };
  await start(h, 10);
  const stopped = await h.done();
  assert.equal(stopped.job.status, 'paused');
  assert.equal(stopped.job.cursor, 'next');
  assert.equal(stopped.job.retryAt, reset * 1000);
  assert.match(stopped.job.endedBy, /HTTP 429.*再開できる目安/);
  assert.equal(stopped.stats.success, 1);
  assert.ok(h.pageWaits.length >= 1);
  const calls = h.directRequests.length;
  assert.equal((await resume(h)).ok, false);
  assert.equal(h.directRequests.length, calls);
  assert.equal(limitedRequests, 1);
});

test('a pause during the next fetch keeps its input cursor and resumes the same page', async () => {
  const h = harness();
  h.pages.push(page(['A'], 'next'));
  const upstream = h.context.fetch;
  let requested;
  const requestStarted = new Promise(resolve => { requested = resolve; });
  let release;
  const requestGate = new Promise(resolve => { release = resolve; });
  h.context.fetch = async (raw, init) => {
    if (raw.includes('/graphql/') && JSON.parse(new URL(raw).searchParams.get('variables')).cursor === 'next') {
      requested();
      await requestGate;
    }
    return upstream(raw, init);
  };
  h.pages.push(page(['B']), page(['B']));
  await start(h, 10);
  await requestStarted;
  await h.request({ type: 'PAUSE_SAVE' });
  release();
  const paused = await h.done();
  assert.equal(paused.job.cursor, 'next');
  assert.equal(paused.job.rounds, 1);
  assert.equal(paused.job.endedBy, 'user-paused');
  assert.equal((await resume(h)).ok, true);
  const completed = await h.done();
  assert.equal(completed.job.coverage.chainIntact, true);
  assert.equal(completed.job.rounds, 2);
  assert.equal(completed.stats.success, 2);
});

test('an older resumed job does not classify an unobserved bookmark as absent', async () => {
  const before = harness();
  before.pages.push(page(['A'], 'next'));
  await start(before, 1);
  await before.done();
  delete before.store.imageSaveJob.coverage;
  before.store.imageSaveJob.issues = ['未対応の投稿項目: tweet-333'];
  const h = harness(before.store);
  h.pages.push(second);
  await resume(h);
  const result = await h.done();
  assert.equal(result.job.endedBy, 'timeline-end');
  assert.equal(result.job.notListed, undefined);
  assert.deepEqual(Array.from(result.job.issues), ['未対応の投稿項目: tweet-333']);
});

test('a missing durable checkpoint prevents absence conclusions after restart', async () => {
  const before = harness();
  before.pages.push(first);
  await start(before, 1);
  await before.done();
  const job = before.store.imageSaveJob;
  job.issues.push('未対応の投稿項目: tweet-333');
  delete before.store[`imageSaveJob:page:${job.id}:1`];
  const h = harness(before.store);
  h.pages.push(second);
  await resume(h);
  const result = await h.done();
  assert.equal(result.job.coverage.chainIntact, false);
  assert.equal(result.job.status, 'review');
  assert.equal(result.job.notListed, undefined);
  assert.ok(result.job.issues.includes('未対応の投稿項目: tweet-333'));
});

test('a canceled bulk download stays retryable even when the timeline has ended', async () => {
  const h = harness();
  const download = h.chrome.downloads.download;
  let cancel = true;
  h.chrome.downloads.download = async options => {
    const id = await download(options);
    if (cancel) Object.assign(h.states.get(id), { state: 'interrupted', error: 'USER_CANCELED' });
    return id;
  };
  h.pages.push(second);
  await start(h, 3);
  const stopped = await h.done();
  assert.equal(stopped.job.endedBy, 'timeline-end');
  assert.equal(stopped.job.status, 'review');
  assert.equal(stopped.stats.failed, 1);
  assert.equal(h.store['savedImage:sample-b'], undefined);
  await h.request({ type: 'RESUME_SAVE', retryFailed: false });
  assert.equal((await h.done()).stats.failed, 1);
  assert.equal(h.calls.length, 1);
  cancel = false;
  const before = h.directRequests.length;
  await resume(h);
  const result = await h.done();
  assert.equal(result.stats.success, 1);
  assert.equal(h.directRequests.length, before);
});
