const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { harness, page, nativeBootstrap } = require('./harness.cjs');
const start = h => h.request({ type: 'SAVE_ALL_VISIBLE_IMAGES', tabId: 1 });
const unknownClient = h => {
  const fetch = h.context.fetch;
  h.context.fetch = async (raw, init) => raw.includes('/i/bookmarks') ? { ok: true, url: raw, text: async () => '<html>Unknown client</html>' } : fetch(raw, init);
};

test('new X onboarding is reported as login required without opening another tab', async () => {
  const h = harness();
  h.context.fetch = async () => ({ ok: true, url: 'https://x.com/i/jf/onboarding/web?redirect_after_login=%2Fi%2Fbookmarks&mode=login' });
  const result = await start(h);
  assert.equal(result.ok, false);
  assert.match(result.error, /Xにログインしてから/);
  assert.equal(h.createdTabs.length, 0);
});

test('native api.x.com POST initializes from its owned tab and replays pagination', async () => {
  const h = harness();
  unknownClient(h);
  const observe = h.observe;
  h.observe = details => {
    const url = 'https://api.x.com/graphql/CAPTURED/Bookmarks';
    const payload = { variables: { count: 5 }, features: { native: true }, fieldToggles: { article: false }, queryId: 'CAPTURED' };
    const request = { ...details, method: 'POST', url, requestId: 'observed-post' };
    h.observeBody({ ...request, requestBody: { raw: [{ bytes: new TextEncoder().encode(JSON.stringify(payload)).buffer }] } });
    observe(request);
  };
  nativeBootstrap(h, page(['A'], 'next'));
  h.pages.push(page(['B']));
  assert.equal((await start(h)).ok, true);
  const result = await h.done();
  assert.equal(result.stats.success, 2);
  assert.equal(result.job.rounds, 2);
  assert.deepEqual(h.removedTabs, [2]);
  const [request] = h.directRequests;
  assert.equal(request.url, 'https://api.x.com/graphql/CAPTURED/Bookmarks');
  assert.equal(request.init.method, 'POST');
  assert.deepEqual(JSON.parse(request.init.body), { variables: { count: 5, cursor: 'next' }, features: { native: true }, fieldToggles: { article: false }, queryId: 'CAPTURED' });
});

for (const mode of ['already-rendered', 'unrendered', 'user-switches-before', 'user-switches-after']) test(`x-web history initialization with ${mode}`, async () => {
  const h = harness(); unknownClient(h);
  const url = new URL('https://api.x.com/graphql/OBSERVED/BookmarkTimeline');
  const feature = '__relay_internal__pv__exampleenabledrelayprovider';
  url.searchParams.set('variables', JSON.stringify({ count: 20, cursor: 'native', [feature]: true }));
  h.chrome.cookies.getAllCookieStores = async () => [{ id: '0', tabIds: [1, 2] }];
  h.backgroundSnap.pageUrl = 'https://x.com/i/history';
  const scope = JSON.stringify([h.backgroundSnap.pageUrl, 'ブックマーク', 'account']);
  let activeTabId = mode === 'user-switches-before' ? 3 : 1;
  const activatedTabs = [];
  const getTab = h.chrome.tabs.get;
  h.chrome.tabs.get = async id => ({ ...await getTab(id), active: id === activeTabId });
  h.chrome.tabs.update = async (id, options) => {
    assert.deepEqual(Object.keys(options), ['active']);
    assert.equal(options.active, true);
    activeTabId = id;
    activatedTabs.push(id);
    return h.chrome.tabs.get(id);
  };
  let scrolled = 0;
  h.chrome.scripting.executeScript = async options => {
    assert.equal(options.target.tabId, 2);
    if (options.args[0] === 'load-native-next') {
      assert.equal(options.args[2], scope);
      scrolled++;
      h.observe({ method: 'GET', tabId: 2, url: url.href, requestHeaders: [{ name: 'authorization', value: 'Bearer native-data' }, { name: 'x-csrf-token', value: 'csrf-test' }] });
      if (mode === 'user-switches-after') activeTabId = 3;
    }
    return [{ result: { available: false, scope, documentId: 2, xWebTimeline: mode === 'already-rendered' || activeTabId === 2 } }];
  };
  let now = Date.now();
  h.context.Date = class extends Date { static now() { return now; } };
  h.context.setTimeout = (callback, ms) => { now += ms; return setImmediate(callback); };
  h.context.clearTimeout = clearImmediate;
  const relayPage = (id, cursor) => {
    const body = page([id], cursor);
    const instruction = body.data.bookmark_timeline_v2.timeline.instructions[0];
    instruction.__typename = instruction.type;
    delete instruction.type;
    instruction.entries = instruction.entries.map(({ entryId, content }) => {
      if (content.cursorType) return {
        entry_id: entryId,
        content: { __typename: 'TimelineTimelineCursor', cursor_type: content.cursorType, value: content.value },
      };
      const result = content.itemContent.tweet_results.result;
      result.media_entities2 = result.legacy.extended_entities.media;
      delete result.legacy.extended_entities;
      if (id === 'B') result.media_entities2 = [{
        type: 'video', id_str: '123',
        video_info: { variants: [
          { bitrate: 256000, content_type: 'video/mp4', url: 'https://video.twimg.com/ext_tw_video/123/pu/vid/320x180/low.mp4' },
          { bitrate: 2176000, content_type: 'video/mp4', url: 'https://video.twimg.com/ext_tw_video/123/pu/vid/1280x720/high.mp4' },
        ] },
      }];
      return {
        entry_id: entryId,
        content: { __typename: 'TimelineTimelineItem', content: { __typename: 'TimelineTweet', tweet_results: { result } } },
      };
    });
    return body;
  };
  h.pages.push(relayPage('A', 'next'), relayPage('B'));
  const started = await start(h);
  if (mode === 'user-switches-before') {
    assert.equal(started.ok, false);
    assert.match(started.error, /30秒以内/);
    assert.deepEqual(activatedTabs, []);
    assert.deepEqual(h.removedTabs, [2]);
    assert.equal(h.calls.length, 0);
    return;
  }
  assert.equal(started.ok, true, started.error);
  const saved = await h.done();
  assert.equal(scrolled, 1);
  assert.equal(saved.stats.success, 2);
  assert.equal(saved.job.rounds, 2);
  assert.ok(h.calls.some(call => call.url.includes('/1280x720/high.mp4')));
  const vars = h.directRequests.filter(call => call.url.includes('/BookmarkTimeline')).map(call => JSON.parse(new URL(call.url).searchParams.get('variables')));
  assert.deepEqual(vars, [{ count: 20, cursor: null, [feature]: true }, { count: 20, cursor: 'next', [feature]: true }]);
  assert.deepEqual(activatedTabs, mode === 'unrendered' ? [2, 1] : mode === 'user-switches-after' ? [2] : []);
  assert.deepEqual(h.removedTabs, [2]);
});

test('unknown client initializes from one inactive native tab, closes it and continues via data', async () => {
  const h = harness(); unknownClient(h); nativeBootstrap(h, page(['A', 'B'], 'next'));
  h.pages.push(page(['C']));
  assert.equal((await start(h)).ok, true);
  assert.deepEqual(h.removedTabs, [2]);
  assert.equal(h.createdTabs[0].active, false); assert.equal(h.createdTabs[0].windowId, 1);
  const result = await h.done(); assert.equal(result.stats.success, 3);
  assert.equal(result.job.status, 'done'); assert.equal(result.job.rounds, 2);
  assert.equal(h.session.bookmarkBootstrapTab, undefined);
  assert.equal(h.injections.length, 1); assert.equal(h.injections[0].world, 'MAIN');
  const requests = h.directRequests.filter(call => call.url.includes('/graphql/'));
  assert.equal(requests.length, 1); assert.equal(JSON.parse(new URL(requests[0].url).searchParams.get('variables')).cursor, 'next');
  h.pages.push(page(['D'])); assert.equal((await start(h)).ok, true); await h.done();
  assert.equal(h.createdTabs.length, 1); assert.ok(!h.removedTabs.includes(1));
});

test('an expired learned route reinitializes from a native tab even after an earlier bootstrap succeeded', async () => {
  const h = harness(); unknownClient(h); nativeBootstrap(h, page(['A']));
  assert.equal((await start(h)).ok, true); await h.done();
  assert.equal(h.createdTabs.length, 1);
  for (const key of Object.keys(h.session)) if (key.startsWith('bookmarkDirect:')) delete h.session[key];
  nativeBootstrap(h, page(['B']));
  assert.equal((await start(h)).ok, true); await h.done();
  assert.equal(h.createdTabs.length, 2); assert.equal(h.session.bookmarkBootstrapTab, undefined);
});

test('first data request rejected by X can initialize from native response without a second click', async () => {
  for (const status of [401, 403]) {
    const h = harness(); nativeBootstrap(h, page(['A'])); const fetch = h.context.fetch;
    h.context.fetch = async (raw, init) => raw.includes('/TEST_QUERY/Bookmarks') ? { ok: false, status } : fetch(raw, init);
    assert.equal((await start(h)).ok, true); const result = await h.done();
    assert.equal(result.stats.success, 1); assert.deepEqual(h.removedTabs, [2]);
    h.context.fetch = async raw => ({ ok: false, status });
    assert.equal((await start(h)).ok, false); assert.equal(h.createdTabs.length, 1);
  }
});

test('malformed native response is not replaced with DOM images and its tab is closed', async () => {
  const h = harness(); unknownClient(h); nativeBootstrap(h, { data: { home: {} } });
  h.snap.urls = ['https://pbs.twimg.com/media/WRONG.jpg'];
  const result = await start(h); assert.equal(result.ok, false); assert.match(result.error, /応答形式/);
  assert.equal(h.calls.length, 0); assert.deepEqual(h.removedTabs, [2]);
  assert.equal(h.session.bookmarkBootstrapTab, undefined);
});

test('account change while native initialization runs stops and closes only its own tab', async () => {
  const h = harness(); unknownClient(h); nativeBootstrap(h);
  const create = h.chrome.tabs.create;
  h.chrome.tabs.create = async options => { const tab = await create(options); h.auth = 'different-account'; return tab; };
  const result = await start(h); assert.equal(result.ok, false); assert.match(result.error, /アカウント/);
  assert.equal(h.calls.length, 0); assert.deepEqual(h.removedTabs, [2]);
});

test('native initialization timeout closes the temporary tab', async () => {
  const h = harness(); unknownClient(h); nativeBootstrap(h);
  h.chrome.scripting.executeScript = async () => [{ result: { available: false } }];
  let now = Date.now();
  h.context.Date = class extends Date { static now() { return now; } };
  h.context.setTimeout = (callback, ms) => { now += ms; return setImmediate(callback); };
  h.context.clearTimeout = clearImmediate;
  const result = await start(h); assert.equal(result.ok, false); assert.match(result.error, /30秒.*通信監視が開始されません/);
  assert.equal(h.calls.length, 0); assert.deepEqual(h.removedTabs, [2]);
  assert.equal(h.session.bookmarkBootstrapTab, undefined);
});

test('native initialization distinguishes an available first page from missing continuation settings', async () => {
  const h = harness(); unknownClient(h);
  h.observe = () => {};
  nativeBootstrap(h, page(['A'], 'next'));
  let now = Date.now();
  h.context.Date = class extends Date { static now() { return now; } };
  h.context.setTimeout = (callback, ms) => { now += ms; return setImmediate(callback); };
  h.context.clearTimeout = clearImmediate;
  const result = await start(h);
  assert.equal(result.ok, false);
  assert.match(result.error, /初回応答は取得しましたが、続きに必要な同じタブのX通信設定/);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.removedTabs, [2]);
});

test('logout redirect closes the initialization tab without downloading', async () => {
  const h = harness(); unknownClient(h); nativeBootstrap(h);
  h.backgroundSnap.pageUrl = 'https://x.com/i/flow/login';
  const result = await start(h); assert.equal(result.ok, false); assert.match(result.error, /ログイン/);
  assert.deepEqual(h.removedTabs, [2]); assert.equal(h.calls.length, 0);
});

test('history redirect waits for the bookmark header to mount before accepting the first page', async () => {
  const h = harness(); unknownClient(h); nativeBootstrap(h, page(['A']));
  h.backgroundSnap.pageUrl = 'https://x.com/i/history';
  let polls = 0;
  h.chrome.scripting.executeScript = async () => [{ result: { available: true, scope: JSON.stringify([h.backgroundSnap.pageUrl, ++polls === 1 ? '' : 'ブックマーク', 'account']), documentId: 2, data: page(['A']) } }];
  assert.equal((await start(h)).ok, true); assert.equal((await h.done()).stats.success, 1);
  assert.equal(polls, 2); assert.deepEqual(h.removedTabs, [2]);
});

test('worker restart cleans up a recorded initialization tab before preparing a new job', async () => {
  const h = harness(); await h.done();
  await h.chrome.tabs.create({ url: 'https://x.com/i/bookmarks', active: false });
  h.session.bookmarkBootstrapTab = { tabId: 2 };
  const direct = vm.runInContext('new DirectBookmarks()', h.context);
  await direct.prepare(1);
  assert.deepEqual(h.removedTabs, [2]); assert.equal(h.session.bookmarkBootstrapTab, undefined);
});
