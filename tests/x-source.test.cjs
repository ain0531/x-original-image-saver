const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { harness, page } = require('./harness.cjs');

const image = (id, name = 'orig') => `https://pbs.twimg.com/media/${id}?format=jpg&name=${name}`;
function download(id, mediaId, filename, extra = {}) {
  return { id, filename, url: image(mediaId), finalUrl: image(mediaId), state: 'complete', exists: true, mime: 'image/jpeg', ...extra };
}
const plain = value => JSON.parse(JSON.stringify(value));

test('v1 exports only image mappings and Chrome-verified original filenames', async () => {
  const h = harness({
    'savedImage:Gsame': { postId: '101', downloadId: 1, path: 'C:/made-up.jpg', token: 'private' },
    'mediaPost:Gsame': '102',
    'mediaPost:Gambiguous': '103',
    'mediaPost:Gsmall': '104',
    'mediaPost:Gmissing': '105',
    'mediaPost:Gredirect': '106',
    'mediaPost:video:789': '999',
    'savedVideo:Gvideo': { postId: '999' },
    'savedImage:Gbad': { postId: 123 },
    'savedImage:../Gbad': { postId: '123' },
    'mediaPost:Gmalformed': { postId: '999' },
  });
  h.states.set(1, download(1, 'Gsame', 'C:\\Pictures\\実際の名前 (2).jpg'));
  h.states.set(2, download(2, 'Gambiguous', 'C:/one.jpg'));
  h.states.set(3, download(3, 'Gambiguous', 'C:/two.jpg'));
  h.states.set(4, download(4, 'Gsmall', 'C:/small.jpg', { url: image('Gsmall', 'large') }));
  h.states.set(5, download(5, 'Gmissing', 'C:/missing.jpg', { exists: false }));
  h.states.set(6, download(6, 'Gredirect', 'C:/redirect.jpg', { finalUrl: image('Gother') }));
  const output = plain(await h.context.buildXSource());
  assert.deepEqual(output, { version: 1, records: [
    { mediaId: 'Gambiguous', postId: '103', unverified: true },
    { mediaId: 'Gmissing', postId: '105', unverified: true },
    { mediaId: 'Gredirect', postId: '106', unverified: true },
    { mediaId: 'Gsame', postId: '101', unverified: true, path: 'C:/Pictures/実際の名前 (2).jpg', mediaName: '実際の名前 (2).jpg' },
    { mediaId: 'Gsame', postId: '102', unverified: true },
    { mediaId: 'Gsmall', postId: '104', unverified: true },
  ] });
});

test('native results preserve separate mappings and scope metadata to the exact tweet and image', async () => {
  const h = harness({ 'mediaPost:Gsame': '999' });
  const body = page(['101', '102']);
  const [first, second] = body.data.bookmark_timeline_v2.timeline.instructions[0].entries.map(
    entry => entry.content.itemContent.tweet_results.result
  );
  for (const tweet of [first, second]) {
    tweet.legacy.extended_entities.media[0].media_url_https = image('Gsame');
    tweet.legacy.full_text = `本文 ${tweet.rest_id}`;
    tweet.core = { user_results: { result: { core: { screen_name: `user_${tweet.rest_id}`, name: `表示名 ${tweet.rest_id}` }, auth_token: 'secret' } } };
  }
  first.quoted_status_result = { result: {
    rest_id: '103',
    legacy: { full_text: '引用元の本文', extended_entities: { media: [{ type: 'photo', media_url_https: image('Gquote') }] } },
  } };
  const parsed = h.context.parseBookmarkPage(body);
  await vm.runInContext('sharedHistory', h.context).rememberPosts(parsed.media, parsed.imageSources);
  const output = plain(await h.context.buildXSource());
  assert.deepEqual(output.records, [
    { mediaId: 'Gquote', postId: '103', text: '引用元の本文' },
    { mediaId: 'Gsame', postId: '101', handle: 'user_101', displayName: '表示名 101', text: '本文 101' },
    { mediaId: 'Gsame', postId: '102', handle: 'user_102', displayName: '表示名 102', text: '本文 102' },
    { mediaId: 'Gsame', postId: '999', unverified: true },
  ]);
});

test('invalid metadata is dropped and current capture enriches only its exact pair', async () => {
  const h = harness({
    'mediaPost:Gsame': '102',
    'xSource:Gsame:101': { verified: true, handle: '@wrong', text: { auth_token: 'private' }, displayName: '保存時の表示名', cookies: ['private'] },
    'xSource:Gsame:bad': { text: 'invalid' },
  });
  assert.deepEqual(plain(await h.context.buildXSource([
    { mediaId: 'Gsame', postId: '101', handle: 'correct', text: '現在の投稿', authorization: 'private' },
  ])), { version: 1, records: [
    { mediaId: 'Gsame', postId: '101', handle: 'correct', displayName: '保存時の表示名', text: '現在の投稿' },
    { mediaId: 'Gsame', postId: '102', unverified: true },
  ] });
});

test('re-export retains an earlier confirmed detail capture after leaving its tab', async () => {
  const h = harness({ 'mediaPost:Gsame': '101' });
  const first = plain(await h.context.buildXSource([{ mediaId: 'Gsame', postId: '101', text: '以前の投稿' }]));
  assert.deepEqual(plain(await h.context.buildXSource()), first);
});

test('verified native text wins over a shortened detail capture', async () => {
  const h = harness({ 'xSource:Gsame:101': { verified: true, text: '完全な本文', handle: 'original' } });
  const output = plain(await h.context.buildXSource([{ mediaId: 'Gsame', postId: '101', text: '短い本文', displayName: '表示名' }]));
  assert.deepEqual(output.records, [{ mediaId: 'Gsame', postId: '101', text: '完全な本文', handle: 'original', displayName: '表示名' }]);
});

function batchHarness(initial) {
  const h = harness(initial);
  const pages = new Map();
  const urls = new Map();
  const visited = [];
  const observers = new Set();
  const creation = h.chrome.tabs.create;
  let clock = 0;
  h.context.clock = () => clock;
  vm.runInContext('Date.now = clock', h.context);
  h.context.setTimeout = (callback, delay) => { clock += delay; queueMicrotask(callback); };
  h.chrome.tabs.create = async options => {
    assert.equal(options.active, false);
    assert.equal(urls.size, 0);
    const tab = await creation(options);
    urls.set(tab.id, options.url);
    return tab;
  };
  h.chrome.tabs.update = async (id, { url }) => {
    assert.ok(urls.has(id));
    const postId = new URL(url).pathname.split('/').at(-1);
    assert.match(url, /^https:\/\/x\.com\/i\/web\/status\/[1-9]\d{0,19}$/);
    visited.push({ postId, at: clock }); urls.set(id, url);
    if (pages.get(postId) === 429) for (const observer of observers) observer({ tabId: id, statusCode: 429 });
    return { id, url };
  };
  h.chrome.tabs.get = async id => ({ id, url: urls.get(id), status: 'complete' });
  const removal = h.chrome.tabs.remove;
  h.chrome.tabs.remove = async id => { assert.ok(urls.delete(id)); await removal(id); };
  h.chrome.webRequest.onHeadersReceived = {
    addListener: observer => observers.add(observer), removeListener: observer => observers.delete(observer),
  };
  h.chrome.scripting.executeScript = async ({ func, args, target }) => {
    assert.equal(func.name, 'readXSourceDetail');
    assert.equal(args[0], urls.get(target.tabId));
    const postId = new URL(args[0]).pathname.split('/').at(-1);
    return [{ result: pages.get(postId) }];
  };
  return { ...h, pages, visited, observers, run: () => Promise.race([
    h.request({ type: 'CAPTURE_X_SOURCE_BATCH' }),
    new Promise(resolve => setImmediate(() => resolve({ error: 'No batch response' }))),
  ]) };
}

const detail = (postId, ids, text) => ({ postId, urls: ids.map(id => image(id)), metadata: { text } });

test('429 stops the batch, keeps exact completed pairs and resumes without re-fetching success', async () => {
  const h = batchHarness({
    'mediaPost:A': '101', 'mediaPost:B': '101', 'mediaPost:C': '102', 'mediaPost:D': '103',
    'mediaPost:E': '104', 'mediaPost:F': '105', 'mediaPost:G': '106', 'mediaPost:H': '107',
    'mediaPost:invalid': '123/../../home', 'mediaPost:tooLong': '999999999999999999999',
    'xSource:done:99': { verified: true, text: 'Saved already' },
  });
  h.pages.set('101', detail('101', ['A', 'B', 'quote'], 'body'));
  h.pages.set('102', 429);
  await h.done();
  const first = await h.run();
  assert.deepEqual(plain(first), { ok: true, attempted: 2, captured: 1, unavailable: 0, remaining: 6, reason: 'rate-limit', postId: '102', repeated: false });
  assert.deepEqual(h.visited.map(v => v.postId), ['101', '102']);
  const records = plain((await h.context.buildXSource()).records);
  assert.equal(records.find(row => row.mediaId === 'B').text, 'body');
  assert.equal(records.some(row => row.mediaId === 'quote'), false);
  h.pages.set('102', detail('102', ['C'], ''));
  for (const [postId, id] of [['103', 'D'], ['104', 'E'], ['105', 'F'], ['106', 'G'], ['107', 'H']]) h.pages.set(postId, detail(postId, [id], 'body'));
  const second = await h.run();
  assert.deepEqual(plain(second), { ok: true, attempted: 5, captured: 5, unavailable: 0, remaining: 1 });
  assert.deepEqual(h.visited.map(v => v.postId), ['101', '102', '102', '103', '104', '105', '106']);
  assert.ok(h.visited.slice(1).every((v, i) => v.at - h.visited[i].at >= 5000));
  assert.equal((await h.context.buildXSource()).records.find(row => row.mediaId === 'C').text, '');
  await h.run();
  assert.equal(h.visited.at(-1).postId, '107');
  assert.equal(h.removedTabs.length, h.visited.length);
  assert.equal(h.observers.size, 0);
});

test('an ambiguous pair stops and is labeled when repeated, while explicit deletion is skipped durably', async () => {
  const h = batchHarness({ 'mediaPost:A': '101', 'mediaPost:B': '102', 'mediaPost:C': '103' });
  h.pages.set('101', { issue: 'deleted' });
  h.pages.set('102', detail('102', ['wrong'], 'body'));
  await h.done();
  assert.deepEqual(plain(await h.run()), { ok: true, attempted: 2, captured: 0, unavailable: 1, remaining: 2, reason: 'ambiguous', postId: '102', repeated: false });
  assert.deepEqual(plain(await h.run()), { ok: true, attempted: 1, captured: 0, unavailable: 0, remaining: 2, reason: 'ambiguous', postId: '102', repeated: true });
  assert.deepEqual(h.visited.map(v => v.postId), ['101', '102', '102']);
});

test('immutable snapshots export changed rows only and retain the outbox after an interrupted download', async () => {
  const h = harness({ 'mediaPost:A': '101', 'mediaPost:B': '102', 'legacyExport': 'x-source.json' });
  const blobs = [];
  const attempts = [];
  h.context.Blob = Blob;
  h.context.URL = class extends URL {
    static createObjectURL(blob) { blobs.push(blob); return 'blob:export-' + blobs.length; }
    static revokeObjectURL() {}
  };
  const downloadFile = h.chrome.downloads.download;
  let interrupt = false;
  h.chrome.downloads.download = async options => {
    attempts.push(plain(options));
    const id = await downloadFile(options);
    if (interrupt) h.states.get(id).state = 'interrupted';
    return id;
  };
  assert.equal(await h.context.exportXSource(), 2);
  interrupt = true;
  await assert.rejects(h.context.exportXSource([{ mediaId: 'A', postId: '101', text: '' }]));
  interrupt = false;
  assert.equal(await h.context.exportXSource(), 1);
  assert.equal(await h.context.exportXSource(), 0);
  assert.deepEqual(await Promise.all(blobs.map(async blob => JSON.parse(await blob.text()))), [
    { version: 1, records: [{ mediaId: 'A', postId: '101', unverified: true }, { mediaId: 'B', postId: '102', unverified: true }] },
    { version: 1, records: [{ mediaId: 'A', postId: '101', text: '' }] },
    { version: 1, records: [{ mediaId: 'A', postId: '101', text: '' }] },
    { version: 1, records: [] },
  ]);
  assert.equal(new Set(attempts.map(a => a.filename)).size, 4);
  for (const attempt of attempts) {
    assert.match(attempt.filename, /^ImageAutoSelector\/x-source-[0-9T-Z-]+-[a-f0-9-]{36}\.json$/);
    assert.equal(attempt.conflictAction, 'uniquify');
  }
  assert.equal(h.store.legacyExport, 'x-source.json');
});
