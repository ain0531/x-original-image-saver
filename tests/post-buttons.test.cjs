const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const flush = () => new Promise(resolve => setImmediate(resolve));
test('permalink-only posts get one save row without a native action group', () => {
  const h = buttonHarness();
  const article = h.make('202');
  article.children[0].children = [];
  article.children[0].textContent = '2h';
  const author = h.document.createElement('a');
  author.href = 'https://x.com/user';
  article.append(author);
  article.children[1].remove();
  h.articles.push(article);
  h.mutate();
  assert.equal(article.querySelectorAll('[data-x-original-save]').length, 1);
  assert.equal(article.children.at(-1).getAttribute('data-x-original-save'), '202');
});
test('a quote permalink and media links cannot replace the outer post ID', () => {
  const h = buttonHarness();
  const outer = h.make('202');
  outer.children[0].children = [];
  const header = h.document.createElement('header');
  header.append(outer.children[0]);
  outer.append(header);
  const quote = h.make('303');
  const media = h.document.createElement('a');
  media.href = 'https://x.com/user/status/999/photo/1';
  outer.append(quote, media);
  h.articles.push(outer, quote);
  h.mutate();
  const rows = outer.querySelectorAll('[data-x-original-save]');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].getAttribute('data-x-original-save'), '202');
  media.href = 'https://x.com/user/status/999';
  header.append(media);
  h.mutate();
  assert.equal(outer.querySelectorAll('[data-x-original-save]').length, 0);
});

test('a quote or card alone does not identify an outer post', () => {
  const h = buttonHarness();
  for (const [tag, attr, value] of [['blockquote'], ['div', 'role', 'link'], ['div', 'data-testid', 'card.wrapper'], ['div', 'data-testid', 'quoteTweet'], ['div']]) {
    const outer = h.make('202');
    outer.children[0].remove();
    const quote = h.document.createElement(tag);
    if (attr) quote.setAttribute(attr, value);
    const link = h.document.createElement('a');
    link.href = 'https://x.com/quoted/status/303';
    link.textContent = '2h';
    const header = h.document.createElement('header');
    header.append(link);
    quote.append(header);
    outer.append(quote);
    h.articles.push(outer);
    h.mutate();
    assert.equal(outer.querySelectorAll('[data-x-original-save]').length, 0);
  }
  const outer = h.articles.at(-1);
  const link = h.document.createElement('a');
  link.href = 'https://x.com/quoted/status/404';
  link.textContent = '2h';
  outer.append(link);
  h.mutate();
  assert.equal(outer.querySelectorAll('[data-x-original-save]').length, 0);
});

test('x-web pairs a nested timestamp with the outer action analytics link', async () => {
  const h = buttonHarness();
  const article = h.make('202');
  const [timeLink, actions] = article.children;
  timeLink.children = [];
  timeLink.textContent = '22分';
  const metadata = h.document.createElement('div');
  metadata.append(timeLink);
  article.append(metadata);
  const quote = h.make('303');
  article.append(quote);
  const analytics = h.document.createElement('a');
  analytics.href = 'https://x.com/user/status/202/analytics';
  actions.append(analytics);
  for (const [kind, label, done] of [
    ['like', '0件のいいね。いいねする', '1件のいいね'],
    ['bookmark', 'ブックマーク', 'ブックマークを削除'],
  ]) {
    const button = article.controls[kind];
    delete button.attributes['data-testid'];
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', 'false');
    button.listeners.click = () => {
      article.clicks.push(kind);
      button.setAttribute('aria-label', done);
      button.setAttribute('aria-pressed', 'true');
    };
  }
  h.articles.push(article, quote);
  h.mutate();
  const row = article.querySelector('[data-x-original-save]');
  assert.equal(row?.getAttribute('data-x-original-save'), '202');
  row.querySelector('button').click();
  await flush();
  assert.deepEqual(article.clicks, ['like', 'bookmark']);
  assert.equal(row.querySelector('button').textContent, '特別保存済み');
  assert.deepEqual(quote.clicks, []);
});

test('x-web article data-href identifies the outer post even without an outer link', () => {
  const h = buttonHarness();
  const outer = h.document.createElement('div');
  outer.setAttribute('role', 'article');
  outer.setAttribute('data-href', '/outer/status/202');
  const quote = h.make('303');
  outer.append(quote);
  const foreign = h.document.createElement('div');
  foreign.setAttribute('role', 'article');
  foreign.setAttribute('data-href', 'https://example.org/outer/status/202');
  h.articles.push(outer, quote, foreign);
  h.mutate();
  assert.equal(outer.querySelector('[data-x-original-save]').getAttribute('data-x-original-save'), '202');
  assert.equal(quote.querySelector('[data-x-original-save]'), null);
  assert.equal(foreign.querySelector('[data-x-original-save]'), null);
});

test('x-web presentational article uses its outer post controls and never toggles saved or quoted controls', async () => {
  const h = buttonHarness();
  const outer = h.document.createElement('div');
  outer.setAttribute('role', 'article');
  outer.setAttribute('data-href', '/user/status/202');
  const presentation = h.make('202');
  presentation.setAttribute('role', 'none');
  const quoteBoundary = h.document.createElement('div');
  quoteBoundary.setAttribute('role', 'link');
  const quote = h.make('303');
  quoteBoundary.append(quote);
  presentation.append(quoteBoundary);
  outer.append(presentation);
  for (const [kind, label, done] of [
    ['like', '2466件のいいね。いいねする\n', '2467件のいいね\n'],
    ['bookmark', 'ブックマーク', 'ブックマークを削除'],
  ]) {
    const button = presentation.controls[kind];
    delete button.attributes['data-testid'];
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', 'false');
    button.listeners.click = () => {
      presentation.clicks.push(kind);
      button.setAttribute('aria-label', done);
      button.setAttribute('aria-pressed', 'true');
    };
  }
  h.articles.push(outer, presentation, quote);
  h.mutate();
  const row = outer.querySelector('[data-x-original-save]');
  assert.equal(row?.getAttribute('data-x-original-save'), '202');
  row.querySelector('button').click();
  await flush();
  assert.deepEqual(presentation.clicks, ['like', 'bookmark']);
  assert.equal(row.querySelector('button').textContent, '特別保存済み');
  row.querySelector('button').click();
  await flush();
  assert.deepEqual(presentation.clicks, ['like', 'bookmark']);
  assert.deepEqual(quote.clicks, []);
});

test('x-web detail identifies the exact post by its action analytics link and handles the counted bookmark label', () => {
  const h = buttonHarness();
  const article = h.make('202');
  const [permalink] = article.children;
  permalink.children = [];
  permalink.textContent = '0:13 · 2026年12月14日';
  const metadata = h.document.createElement('div');
  const time = h.document.createElement('span');
  time.append(permalink);
  const analytics = h.document.createElement('a');
  analytics.href = 'https://x.com/user/status/202/analytics';
  metadata.append(time, analytics);
  article.append(metadata);
  const bookmark = article.controls.bookmark;
  delete bookmark.attributes['data-testid'];
  bookmark.setAttribute('aria-label', '473 件のブックマーク。ブックマーク');
  bookmark.setAttribute('aria-pressed', 'false');
  h.articles.push(article);
  h.context.location.href = 'https://x.com/user/status/303';
  h.mutate();
  assert.equal(article.querySelector('[data-x-original-save]'), null);
  h.context.location.href = 'https://x.com/user/status/202';
  h.mutate();
  assert.equal(article.querySelector('[data-x-original-save]')?.getAttribute('data-x-original-save'), '202');
  assert.equal(h.context.__xPostDom.control(article, 'bookmark'), bookmark);
  bookmark.setAttribute('aria-label', '475件のブックマーク。ブックマークに追加済み');
  bookmark.setAttribute('aria-pressed', 'true');
  assert.equal(h.context.__xPostDom.control(article, 'bookmark'), undefined);
  assert.equal(h.context.__xPostDom.control(article, 'removeBookmark'), bookmark);
  metadata.remove();
  article.append(time, analytics);
  h.mutate();
  assert.equal(article.querySelector('[data-x-original-save]'), null);
});

test('aria-pressed changes identify confirmed actions without test IDs', () => {
  const h = buttonHarness();
  const article = h.articles[0];
  for (const [kind, label] of [['like', 'いいね'], ['bookmark', 'ブックマークに追加']]) {
    const control = article.controls[kind];
    delete control.attributes['data-testid'];
    control.setAttribute('aria-label', label);
    control.setAttribute('aria-pressed', 'true');
  }
  h.mutate([{ type: 'attributes', attributeName: 'aria-pressed', target: article.controls.like }]);
  assert.equal(article.querySelector('[data-x-original-save]').querySelector('button').textContent, '特別保存済み');
});
function buttonHarness(active = true, selections = {}) {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.style = {}; this.listeners = {}; this.isConnected = true; }
    get tagName() { return this.tag.toUpperCase(); }
    get parentElement() { return this.parent; }
    get nextElementSibling() {
      const siblings = this.parent?.children ?? [];
      return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    append(...nodes) { for (const node of nodes) { if (node.parent) node.parent.children = node.parent.children.filter(child => child !== node); node.parent = this; this.children.push(node); } }
    after(node) {
      this.parent.append(node);
      const siblings = this.parent.children;
      siblings.pop();
      siblings.splice(siblings.indexOf(this) + 1, 0, node);
    }
    setAttribute(key, value) { this.attributes[key] = value; }
    getAttribute(key) { return this.attributes[key] ?? null; }
    toggleAttribute(key, force) { if (force) this.setAttribute(key, ''); else delete this.attributes[key]; }
    matches(selector) {
      const attribute = selector.match(/^:has\(> \[([^\]]+)\]\)$/)?.[1];
      return this.children.some(child => child.getAttribute(attribute) !== null);
    }
    closest(selector) {
      const match = selector.split(',').some(raw => {
        const part = raw.trim();
        const attr = part.match(/^\[([^=\]]+)(?:="([^"]+)")?\]$/);
        return attr ? (attr[2] ? this.getAttribute(attr[1]) === attr[2] : this.getAttribute(attr[1]) !== null) : this.tag === part;
      });
      return match ? this : this.parent?.closest(selector) ?? null;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    querySelectorAll(selector) {
      const all = this.children.flatMap(child => [child, ...child.querySelectorAll('*')]);
      if (selector === '*') return all;
      return all.filter(child => selector.split(',').some(raw => {
        const s = raw.trim();
        if (s === 'a[href]') return child.tag === 'a';
        const attr = s.match(/^\[([^=\]]+)(?:="([^"]+)")?\]$/);
        return attr ? attr[2] ? child.getAttribute(attr[1]) === attr[2] : child.getAttribute(attr[1]) !== null : child.tag === s;
      }));
    }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    click() { this.listeners.click?.({ preventDefault() {}, stopPropagation() {} }); }
    dispatchEvent(event) { this.listeners[event.type]?.(event); }
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this);
      this.parent = null; this.isConnected = false;
    }
  }
  const make = id => {
    const article = new Element('article'), link = new Element('a'), group = new Element('div');
    link.href = 'https://x.com/user/status/' + id; link.append(new Element('time'));
    group.setAttribute('role', 'group'); article.append(link, group);
    article.controls = {}; article.clicks = [];
    for (const [off, on] of [['like', 'unlike'], ['bookmark', 'removeBookmark']]) {
      const control = new Element('button'); control.setAttribute('data-testid', off);
      control.listeners.click = () => { article.clicks.push(off); if (!control.fail) control.setAttribute('data-testid', on); };
      article.controls[off] = control; group.append(control);
    }
    return article;
  };
  const articles = [make('101')], timeouts = new Map(), intervals = [], requests = [];
  const overlays = new Element('div');
  let observer, nextTimer = 0;
  const document = {
    documentElement: {}, querySelector: () => ({ querySelectorAll: () => articles }),
    querySelectorAll: selector => [...overlays.querySelectorAll(selector), ...articles.flatMap(article => article.querySelectorAll(selector))],
    createElement: tag => new Element(tag), addEventListener() {}, removeEventListener() {},
  };
  const chrome = { storage: { local: { get: async () => ({ specialSaveBookmarkFolders: selections }) }, onChanged: { addListener() {} } }, runtime: { id: 'test', getManifest: () => { if (!active) throw new Error('Extension context invalidated'); return {}; }, sendMessage: async message => { requests.push(message); throw new Error('No download messages allowed'); } } };
  class Observer { constructor(callback) { this.callback = callback; observer = this; } observe() {} disconnect() { this.disconnected = true; } }
  const listeners = new Map();
  const window = {
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type); },
  };
  const context = vm.createContext({ document, chrome, window, Element, location: { href: 'https://x.com/home' }, URL, MutationObserver: Observer,
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    getComputedStyle: element => ({ display: 'block', flexDirection: 'row', ...element.style }),
    setInterval: callback => { intervals.push(callback); return intervals.length; }, clearInterval() {},
    setTimeout: (callback, ms) => { const id = ++nextTimer; if (ms === 100) queueMicrotask(callback); else timeouts.set(id, { callback, ms }); return id; }, clearTimeout: id => timeouts.delete(id),
  });
  vm.runInContext(fs.readFileSync('dist/post-dom.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('dist/post-buttons.js', 'utf8'), context);
  const runScheduled = (duration = 80) => {
    for (const [id, { callback, ms }] of [...timeouts]) {
      if (ms !== duration) continue;
      timeouts.delete(id); callback();
    }
  };
  return {
    articles, requests, document, chrome, context, make, overlays, listeners, get observer() { return observer; },
    set active(value) { active = value; }, tick: () => intervals[0](),
    runTimeout: runScheduled,
    mutate(records = [{ type: 'childList' }]) { observer.callback(records); runScheduled(); },
    resize() { listeners.get('resize')(); runScheduled(); },
  };
}
const rows = article => article.querySelectorAll('[data-x-original-save]');
test('save row immediately follows the action group and targets only the clicked post', async () => {
  const h = buttonHarness();
  assert.equal(rows(h.articles[0]).length, 1);
  const group = h.articles[0].controls.like.parentElement;
  assert.equal(group.nextElementSibling, rows(h.articles[0])[0]);
  assert.equal(rows(group).length, 0);
  h.mutate(); assert.equal(rows(h.articles[0]).length, 1);
  h.articles.push(h.make('202')); h.mutate();
  const row = rows(h.articles[1])[0], button = row.children[0], status = row.children[1];
  button.click(); button.click(); await flush();
  assert.deepEqual(h.articles[1].clicks, ['like', 'bookmark']);
  assert.deepEqual(h.articles[0].clicks, []); assert.deepEqual(h.requests, []);
  assert.equal(button.getAttribute('aria-pressed'), 'true'); assert.equal(button.textContent, '特別保存済み');
  assert.equal(status.textContent, 'いいね・ブックマーク済み'); assert.equal(button.disabled, false);
  button.click(); await flush(); assert.deepEqual(h.articles[1].clicks, ['like', 'bookmark']);
});
test('redrawing the action group moves the same save row directly after it', async () => {
  const h = buttonHarness(), article = h.articles[0], row = rows(article)[0];
  const previousGroup = article.controls.like.parentElement;
  const replacementParent = h.document.createElement('div');
  const replacementGroup = h.document.createElement('div');
  const footer = h.document.createElement('div');
  replacementParent.style.display = 'flex';
  replacementGroup.setAttribute('role', 'group');
  previousGroup.remove();
  replacementGroup.append(article.controls.like, article.controls.bookmark);
  replacementParent.append(replacementGroup, footer);
  article.append(replacementParent);
  row.children[3].textContent = '保存結果';

  h.mutate();
  assert.deepEqual(replacementParent.children, [replacementGroup, row, footer]);
  assert.equal(rows(article).length, 1);
  assert.equal(row.children[3].textContent, '保存結果');
  assert.equal(row.getAttribute('data-x-original-save-wrap'), '');
  assert.match(row.style.cssText, /(?:^|;)width:100%;/);
  assert.match(row.children[0].style.cssText, /max-width:100%;.*overflow-wrap:anywhere/);

  replacementGroup.after = () => assert.fail('the save row is already in position');
  h.mutate();
  row.children[0].click(); await flush();
  assert.deepEqual(article.clicks, ['like', 'bookmark']);
});
test('manifest CSS wraps only horizontal flex parents, including after a layout change', () => {
  const script = require('../manifest.json').content_scripts.find(entry => entry.js.includes('dist/post-buttons.js'));
  const css = fs.readFileSync(script.css[0], 'utf8');
  assert.match(css, /:has\(> \[data-x-original-save\]\[data-x-original-save-wrap\]\)\s*\{\s*flex-wrap:\s*wrap/);

  const h = buttonHarness(), parent = h.articles[0], row = rows(parent)[0];
  const marker = 'data-x-original-save-wrap';
  assert.equal(row.getAttribute(marker), null);
  parent.style.display = 'inline-flex';
  parent.style.flexDirection = 'row-reverse';
  h.mutate([{ type: 'attributes', attributeName: 'style', target: parent }]);
  assert.equal(row.getAttribute(marker), '');

  parent.style.flexDirection = 'column';
  h.resize();
  assert.equal(row.getAttribute(marker), null);
  parent.style.flexDirection = 'column-reverse';
  h.mutate();
  assert.equal(row.getAttribute(marker), null);
});
test('existing like is preserved, bookmark alone is added, and native changes update state', async () => {
  const h = buttonHarness(), article = h.articles[0], button = rows(article)[0].children[0];
  article.controls.like.setAttribute('data-testid', 'unlike');
  button.click(); await flush(); assert.deepEqual(article.clicks, ['bookmark']);
  article.controls.like.setAttribute('data-testid', 'like'); h.mutate();
  assert.equal(button.getAttribute('aria-pressed'), 'false'); assert.equal(button.textContent, '特別保存');
});
test('partial failure is reported and retry does not undo the successful action', async () => {
  const h = buttonHarness(), article = h.articles[0], row = rows(article)[0];
  article.controls.bookmark.fail = true;
  row.children[0].click(); await flush();
  assert.match(row.children[1].textContent, /ブックマークの反映を確認できません/);
  assert.equal(row.children[0].getAttribute('aria-pressed'), 'false');
  article.controls.bookmark.fail = false; row.children[0].click(); await flush();
  assert.deepEqual(article.clicks, ['like', 'bookmark', 'bookmark']); assert.deepEqual(h.requests, []);
});
function shareMenu(h, article, { reflect = true } = {}) {
  article.controls.bookmark.remove();
  const share = h.document.createElement('button');
  share.setAttribute('data-testid', 'share');
  article.controls.like.parentElement.append(share);
  const menu = h.document.createElement('div'), item = h.document.createElement('div');
  menu.setAttribute('role', 'menu');
  item.setAttribute('role', 'menuitem');
  menu.append(item);
  let saved = false;
  menu.addEventListener('keydown', event => { if (event.key === 'Escape') menu.remove(); });
  item.listeners.click = () => {
    article.clicks.push(saved ? 'removeFromMenu' : 'menuBookmark');
    if (reflect) saved = !saved;
    menu.remove();
  };
  share.listeners.click = () => {
    article.clicks.push('share');
    item.textContent = saved ? 'ブックマークを削除' : 'ブックマークに追加';
    h.overlays.append(menu);
  };
}
test('missing bookmark and share controls surface a reason without asking for a new tab', async () => {
  const h = buttonHarness(), article = h.articles[0], row = rows(article)[0];
  article.controls.bookmark.remove();
  row.children[0].click(); await flush();
  assert.match(row.children[1].textContent, /ブックマーク・共有の操作ボタンを確認できません/);
  assert.deepEqual(h.requests, []);
  assert.equal(row.children[0].getAttribute('aria-pressed'), 'false');
});
test('the target share menu verifies the bookmark before folder registration and never toggles it off', async () => {
  const h = buttonHarness(true, { login: { id: '10', name: '資料' } });
  h.articles.push(h.make('202')); h.mutate();
  const article = h.articles[1], row = rows(article)[0];
  shareMenu(h, article);
  h.chrome.runtime.sendMessage = async message => {
    h.requests.push(message);
    return message.type === 'CHECK_SPECIAL_SAVE_BOOKMARK' ? { ok: true, observed: false }
      : { ok: true, configured: true, folder: { id: '10', name: '資料' } };
  };
  row.children[0].click(); row.children[0].click(); await flush();
  assert.deepEqual(article.clicks, ['like', 'share', 'menuBookmark', 'share']);
  assert.deepEqual(h.articles[0].clicks, []);
  assert.equal(h.overlays.children.length, 0);
  assert.deepEqual(h.requests.map(({ type, postId }) => [type, postId]), [
    ['CHECK_SPECIAL_SAVE_BOOKMARK', '202'], ['SPECIAL_SAVE_FOLDER', '202'],
  ]);
  assert.match(row.children[1].textContent, /フォルダ「資料」に登録済み/);
  row.children[0].click(); await flush();
  assert.deepEqual(article.clicks, ['like', 'share', 'menuBookmark', 'share', 'share']);
  assert.equal(h.overlays.children.length, 0);
});
test('a preexisting menu stays untouched and blocks the share fallback', async () => {
  const h = buttonHarness(), article = h.articles[0], row = rows(article)[0];
  shareMenu(h, article);
  const other = h.document.createElement('div'), item = h.document.createElement('div');
  other.setAttribute('role', 'menu'); item.setAttribute('role', 'menuitem'); item.textContent = 'ブックマークに追加';
  item.listeners.click = () => assert.fail('clicked the other menu');
  other.append(item); h.overlays.append(other);
  row.children[0].click(); await flush();
  assert.deepEqual(article.clicks, ['like']);
  assert.deepEqual(h.overlays.children, [other]);
  assert.match(row.children[1].textContent, /開いているメニューを閉じて/);
});
test('unconfirmed menu state or failed native communication prevents folder registration', async () => {
  for (const nativeFailure of [false, true]) {
    const h = buttonHarness(true, { login: { id: '10', name: '資料' } });
    const article = h.articles[0], row = rows(article)[0];
    shareMenu(h, article, { reflect: nativeFailure });
    h.chrome.runtime.sendMessage = async message => {
      h.requests.push(message);
      return nativeFailure ? { ok: false, error: 'Xの通常ブックマーク通信が失敗しました。' } : { ok: true, observed: false };
    };
    row.children[0].click(); await flush(); h.mutate();
    assert.deepEqual(h.requests.map(({ type }) => type), ['CHECK_SPECIAL_SAVE_BOOKMARK']);
    assert.equal(article.clicks.filter(click => click === 'menuBookmark').length, 1);
    assert.equal(h.overlays.children.length, 0);
    assert.match(row.children[1].textContent, nativeFailure ? /通信が失敗/ : /ブックマークの反映を確認できません/);
    assert.equal(row.children[0].getAttribute('aria-pressed'), 'false');
  }
});
test('disabling extension removes its buttons and disconnects the observer', () => {
  const h = buttonHarness(); h.active = false; h.tick();
  assert.equal(h.document.querySelectorAll('[data-x-original-save]').length, 0); assert.equal(h.observer.disconnected, true);
  assert.equal(h.listeners.has('resize'), false);
  const disabled = buttonHarness(false); assert.equal(disabled.document.querySelectorAll('[data-x-original-save]').length, 0);
});

test('local save sits below special save and targets only the clicked timeline post', async () => {
  const h = buttonHarness(); h.articles.push(h.make('202')); h.mutate();
  const row = rows(h.articles[1])[0], button = row.children[2];
  assert.match(row.style.cssText, /flex-direction:column/);
  assert.equal(row.children[0].textContent, '特別保存'); assert.equal(button.textContent, 'ローカル保存');
  h.chrome.runtime.sendMessage = async message => {
    h.requests.push(message);
    return { ok: true, job: { id: 'job', status: 'done' }, busy: false, stats: { success: 3, skipped: 1, failed: 0 } };
  };
  button.click(); button.click(); await flush();
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0].type, 'LOCAL_SAVE_POST'); assert.equal(h.requests[0].postId, '202');
  assert.deepEqual(h.articles[1].clicks, []); assert.deepEqual(h.articles[0].clicks, []);
  assert.match(row.children[3].textContent, /保存完了: 3/); assert.match(row.children[3].textContent, /保存済み: 1/);
  assert.equal(button.disabled, false); assert.equal(button.textContent, 'ローカル保存');
  h.mutate(); assert.equal(rows(h.articles[1]).length, 1); assert.equal(rows(h.articles[1])[0].children.length, 4);
});

test('local save monitors its job until completion and exposes download failures', async () => {
  const h = buttonHarness(), row = rows(h.articles[0])[0], button = row.children[2];
  h.chrome.runtime.sendMessage = async message => {
    h.requests.push(message);
    const done = message.type === 'GET_LOCAL_SAVE_STATUS';
    return { ok: true, job: { id: 'job', status: done ? 'review' : 'running', endedBy: 'current-post', issues: [] }, busy: !done, stats: { success: 0, skipped: 0, failed: done ? 1 : 0 }, failures: done ? ['A: NETWORK_FAILED'] : [] };
  };
  button.click(); await flush(); assert.equal(button.disabled, true);
  h.runTimeout(500); await flush();
  assert.equal(h.requests[1].type, 'GET_LOCAL_SAVE_STATUS'); assert.equal(h.requests[1].jobId, 'job');
  assert.equal(h.requests[1].postId, '101'); assert.equal(button.disabled, false);
  assert.match(row.children[3].textContent, /NETWORK_FAILED/);
});

test('local save errors remain next to that post and preserve special-save controls', async () => {
  const h = buttonHarness(), row = rows(h.articles[0])[0];
  h.chrome.runtime.sendMessage = async () => ({ ok: false, error: '保存処理中です。' });
  row.children[2].click(); await flush();
  assert.match(row.children[3].textContent, /保存処理中/); assert.equal(row.children[2].disabled, false);
  assert.equal(row.children[0].textContent, '特別保存'); assert.deepEqual(h.articles[0].clicks, []);
});

test('recycled timeline article never saves using its old post ID', async () => {
  const h = buttonHarness(), article = h.articles[0], row = rows(article)[0];
  article.querySelector('a[href]').href = 'https://x.com/user/status/999';
  row.children[2].click(); await flush(); assert.deepEqual(h.requests, []);
  h.mutate(); assert.equal(rows(article)[0].getAttribute('data-x-original-save'), '999');
});

test('folder special save adds an already bookmarked post and reports the exact folder', async () => {
  const h = buttonHarness(true, { login: { id: '10', name: '資料' } });
  await flush(); h.mutate();
  const article = h.articles[0], row = rows(article)[0];
  article.controls.like.setAttribute('data-testid', 'unlike'); article.controls.bookmark.setAttribute('data-testid', 'removeBookmark');
  h.chrome.runtime.sendMessage = async message => { h.requests.push(message); return { ok: true, configured: true, folder: { id: '10', name: '資料' } }; };
  h.mutate(); assert.equal(row.children[0].getAttribute('aria-pressed'), 'false');
  row.children[0].click(); await flush();
  assert.deepEqual(article.clicks, []); assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].type, 'SPECIAL_SAVE_FOLDER'); assert.equal(h.requests[0].postId, '101');
  assert.match(row.children[1].textContent, /フォルダ「資料」に登録済み/);
});
test('folder rejection remains visible and retry never toggles the native bookmark off', async () => {
  const h = buttonHarness(true, { login: { id: '10', name: '資料' } }); await flush(); h.mutate();
  const row = rows(h.articles[0])[0];
  h.chrome.runtime.sendMessage = async () => ({ ok: false, error: '保存先が消失' });
  row.children[0].click(); await flush();
  assert.match(row.children[1].textContent, /いいね・通常のブックマーク済み。フォルダ登録は未完了です。.*保存先が消失/);
  assert.equal(row.children[0].getAttribute('aria-pressed'), 'false');
  row.children[0].click(); await flush(); assert.deepEqual(h.articles[0].clicks, ['like', 'bookmark']);
});

test('native X article replacement during both controls still registers the folder and displays the result on the new row', async () => {
  const h = buttonHarness(true, { login: { id: '10', name: '資料' } }); await flush(); h.mutate();
  const original = h.articles[0], clicked = rows(original)[0].children[0];
  original.controls.like.listeners.click = () => {
    const next = h.make('101'); next.controls.like.setAttribute('data-testid', 'unlike');
    next.controls.bookmark.listeners.click = () => {
      const newest = h.make('101'); newest.controls.like.setAttribute('data-testid', 'unlike'); newest.controls.bookmark.setAttribute('data-testid', 'removeBookmark');
      next.isConnected = false; h.articles[0] = newest; h.mutate();
      assert.equal(rows(newest)[0].children[0].disabled, true);
      rows(newest)[0].children[0].click();
    };
    original.isConnected = false; h.articles[0] = next; h.mutate();
  };
  h.chrome.runtime.sendMessage = async message => { h.requests.push(message); return { ok: true, configured: true, folder: { id: '10', name: '資料' } }; };
  clicked.click(); await flush(); h.mutate();
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0].postId, '101');
  assert.match(rows(h.articles[0])[0].children[1].textContent, /フォルダ「資料」に登録済み/);
  assert.equal(rows(h.articles[0])[0].children[0].disabled, false);
  const final = h.make('101'); h.articles[0].isConnected = false; h.articles[0] = final; h.mutate();
  assert.match(rows(final)[0].children[1].textContent, /フォルダ「資料」に登録済み/);
});
test('a row replaced while the folder request is pending keeps its error visible', async () => {
  const h = buttonHarness(true, { login: { id: '10', name: '資料' } }); await flush(); h.mutate();
  let finish;
  h.chrome.runtime.sendMessage = () => new Promise(resolve => { finish = resolve; });
  rows(h.articles[0])[0].children[0].click(); await flush();
  const next = h.make('101'); next.controls.like.setAttribute('data-testid', 'unlike'); next.controls.bookmark.setAttribute('data-testid', 'removeBookmark');
  h.articles[0].isConnected = false; h.articles[0] = next; h.mutate();
  assert.match(rows(next)[0].children[1].textContent, /指定フォルダへ登録しています/);
  finish({ ok: false, error: '指定フォルダに含まれていません' }); await flush(); h.mutate();
  assert.match(rows(next)[0].children[1].textContent, /フォルダ登録.*含まれていません/);
});
test('a stalled folder response releases the post button and reports timeout', async () => {
  const h = buttonHarness(true, { login: { id: '10', name: '資料' } });
  const row = rows(h.articles[0])[0];
  h.chrome.runtime.sendMessage = () => new Promise(() => {});
  row.children[0].click(); await flush();
  assert.match(row.children[1].textContent, /指定フォルダへ登録しています/);
  h.runTimeout(65000); await flush();
  assert.equal(row.children[0].disabled, false);
  assert.match(row.children[1].textContent, /フォルダ登録の応答が時間切れ/);
});
