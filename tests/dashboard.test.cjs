const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { readFileSync } = require('node:fs');
const digests = new Set();
const webCrypto = { subtle: { digest(...args) {
  const task = crypto.subtle.digest(...args);
  digests.add(task);
  return task.finally(() => digests.delete(task));
} } };
async function tick() {
  do {
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all(digests);
  } while (digests.size);
  await new Promise(resolve => setImmediate(resolve));
}

class Element {
  children = [];
  listeners = {};
  constructor(tag, { cls = '', text = '', attr = {} } = {}) {
    Object.assign(this, { tag, text, attr, classes: new Set(cls.split(' ')) });
  }
  createEl(tag, options) {
    const el = new Element(tag, options);
    this.children.push(el);
    return el;
  }
  addClass(cls) { this.classes.add(cls); }
  removeClass(cls) { this.classes.delete(cls); }
  empty() { this.children = []; this.text = ''; }
  setText(text) { this.text = text; }
  setAttribute(key, value) { this.attr[key] = value; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  async click() { if (!this.disabled) await this.listeners.click(); await tick(); }
  *all() { for (const el of this.children) { yield el; yield* el.all(); } }
  querySelector(selector) {
    return [...this.all()].find(el => selector.startsWith('.') ? el.classes.has(selector.slice(1)) :
      selector === el.tag || selector === `[data-index="${el.attr['data-index']}"]`);
  }
}
class TFile {
  constructor(path, body) {
    Object.assign(this, { path, body, basename: path.split('/').pop().replace(/\.md$/, ''),
      extension: path.split('.').pop(), stat: { ctime: 1, mtime: 1 } });
  }
}
const notices = [];
const host = {
  Plugin: class {}, MarkdownView: class {}, PluginSettingTab: class {}, TFile, normalizePath: p => p,
  Notice: class { constructor(text) { notices.push(text); } },
  ItemView: class {
    constructor(leaf) {
      this.app = leaf.app;
      this.containerEl = new Element('div');
      this.containerEl.createEl('div');
      this.contentEl = this.containerEl.createEl('div');
    }
  },
};

function load(entry) {
  const code = entry === 'main.js' ? readFileSync(entry, 'utf8') : buildSync({
    entryPoints: [entry], bundle: true, write: false,
    platform: 'node', format: 'cjs', external: ['obsidian'],
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('module', 'require', 'crypto', code)(mod, id => id === 'obsidian' ? host : require(id), webCrypto);
  return mod.exports;
}
const { generateNoteId } = load('src/core/domain/utils/note-id.ts');
const { RecommendationView } = load('src/views/recommendation-view.ts');
const result = { classification: '적용 사례', reason: '합성 사례로 가설을 확인한다.' };

function fixture(folder = 'Notes', name = 'secondbrain') {
  const source = new TFile(folder + '/202612280000 Source.md', 'source text');
  const target = new TFile(folder + '/sub/대상 + 10%.md', 'target text');
  const other = new TFile(folder + '/202612280001 Other.md', 'other text');
  const files = [source, target, other];
  const opened = [], writes = [];
  const vault = {
    getName: () => name, getFiles: () => files,
    getAbstractFileByPath: path => files.find(f => f.path === path),
    cachedRead: async f => f.body, read: async f => f.body,
    modify: async (f, text) => { f.body = text; writes.push(f); },
    process: async (f, fn) => { f.body = fn(f.body); writes.push(f); return f.body; },
  };
  const workspace = {
    active: source, getActiveFile: () => workspace.active,
    getLeaf: () => ({ openFile: async f => {
      opened.push(f);
      workspace.active = f;
      workspace.onFile?.(f);
    } }),
  };
  const metadataCache = {
    getFileCache: () => null,
    fileToLinktext: f => f.basename,
    getFirstLinkpathDest: path => files.find(f => [f.path, f.path.slice(0, -3), f.basename, f.basename + '.md'].includes(path)),
  };
  return { app: { vault, workspace, metadataCache }, source, target, other, files, opened, writes };
}

function recommendation(f) {
  return { title: f.basename, filePath: f.path, noteId: generateNoteId(f.path), reasons: [], score: 0.8 };
}

async function regular() {
  const data = fixture();
  const { app, target } = data;
  const calls = [], adds = [];
  const view = new RecommendationView({ app },
    { execute: async () => ({ success: true, recommendations: [recommendation(target)] }) },
    { llm: {}, zettelkastenFolder: 'Notes' }, undefined,
    { isReady: () => true, getCachedReason: () => null,
      generateConnectionReason: async (...args) => { calls.push(args); return result; } },
    { execute: async req => { adds.push(req); return { success: true }; } });
  await view.onOpen();
  await view.refresh();
  await tick();
  return { ...data, view, calls, adds, find: selector => view.contentEl.querySelector(selector) };
}

test('reason generation reads the target body by filePath', async () => {
  const { calls, target } = await regular();
  assert.equal(calls.at(-1)?.[5], target.body);
});

test('clicking the recommendation opens the exact target', async () => {
  const { opened, target, find } = await regular();
  await find('.pkm-recommendation-title').click();
  assert.deepEqual(opened, [target]);
});

test('the add button uses the generated reason', async () => {
  const { adds, find } = await regular();
  await find('.pkm-add-connection-btn').click();
  assert.equal(adds[0]?.reason, result.reason);
});

const { default: Plugin } = load(process.env.TEST_BUNDLE ? 'main.js' : 'src/main.ts');

function dashboard(name = 'secondbrain') {
  notices.length = 0;
  const folder = name === 'secondbrain' ? 'Notes' : '01_Wiki';
  const data = fixture(folder, name);
  const { app, source, target } = data;
  const { workspace } = app;
  const plugin = new Plugin();
  let handler, ready, create, leaf;
  const prompts = [];
  const commands = [];
  Object.assign(plugin, {
    app,
    loadData: async () => ({ zettelkastenFolder: folder, autoShowRecommendations: true, useSemanticSimilarity: false }),
    saveData: async () => {},
    registerObsidianProtocolHandler: (action, fn) => {
      assert.equal(action, 'pkm-recommend');
      handler = fn;
    },
    registerView: (_, fn) => { create = fn; },
    addCommand: cmd => commands.push(cmd),
    registerEvent() {}, addRibbonIcon() {}, addSettingTab() {},
    addStatusBarItem: () => new Element('div'),
  });
  Object.assign(workspace, {
    onLayoutReady: fn => { ready = fn; },
    on: (event, fn) => { if (event === 'file-open') workspace.onFile = fn; },
    getLeavesOfType: type => leaf && type === 'pkm-recommendations-view' ? [leaf] : [],
    getRightLeaf: () => ({
      app,
      async setViewState() {
        leaf = this;
        leaf.view = create(this);
        await leaf.view.onOpen();
      },
    }),
    revealLeaf: async () => {},
  });
  const loading = plugin.onload();
  const start = async (provider = async () => ({ text: JSON.stringify(result) })) => {
    await loading;
    if (provider) plugin.connectionReasonService.setProvider({
      generateCompletion: req => { prompts.push(req.prompt); return provider(req); },
    });
    ready();
    await tick();
  };
  const send = async (overrides = {}, desktop = true) => {
    const query = Object.entries({ vault: name, source: source.path, target: target.path, ...overrides })
      .map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&');
    const url = new URL('obsidian://pkm-recommend?' + query);
    const params = Object.fromEntries(url.searchParams);
    if (desktop) delete params.vault;
    await handler({ action: url.hostname, ...params });
    await tick();
  };
  return {
    ...data, plugin, prompts, start, send, loading, commands,
    view: () => leaf?.view,
    find: selector => leaf.view.contentEl.querySelector(selector),
    text: value => [...leaf.view.contentEl.all()].find(el => el.text === value),
  };
}

test('cold desktop URI opens source, pins above ranked notes and edits only after an explicit click', async () => {
  const d = dashboard();
  const { source, target, app, find, text, send, start, prompts, opened, writes } = d;
  app.metadataCache.getFileCache = () => ({ frontmatter: { tags: ['fixture'] } });
  await send();
  assert.equal(opened.length, 0);
  await start();
  assert.deepEqual(opened, [source]);
  assert.equal(writes.length, 0);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(source.body) && prompts[0].includes(target.body));
  const list = find('.pkm-recommendations-list');
  assert.equal(list.children.length, 2);
  assert.equal(list.children[0].querySelector('.pkm-dashboard-label').text, '대시보드에서 고른 후보');
  assert.equal(find('.pkm-recommendation-title').text, target.basename);
  assert.equal(find('.pkm-classification-badge').text, result.classification);
  assert.equal(find('.pkm-connection-reason-text').text, result.reason);
  await text('수정').click();
  find('select').value = '상위 맥락';
  find('textarea').value = '직접 검토한 사유';
  await text('적용').click();
  assert.equal(writes.length, 0);
  const process = app.vault.process;
  app.vault.process = (file, fn) => {
    file.body += '\n사용자의 동시 편집\n\n### 🏷️ 관련 태그\n';
    return process(file, fn);
  };
  const button = find('.pkm-add-connection-btn');
  await Promise.all([button.click(), button.click()]);
  assert.deepEqual(writes, [source]);
  assert.equal(source.body, 'source text\n사용자의 동시 편집\n\n### 🔗 연결된 노트\n\n- [[대상 + 10%]] • 상위 맥락 — 직접 검토한 사유\n\n### 🏷️ 관련 태그\n');
  assert.equal(target.body, 'target text');
  assert.equal(button.disabled, true);
});

test('reject bad paths for either note before opening files, reading bodies or sending data', async () => {
  const d = dashboard();
  await d.start();
  let reads = 0;
  d.app.vault.cachedRead = async () => { reads++; };
  d.files.push(new TFile('Notes2/f.md'), new TFile('Notes/a.png'), { path: 'Notes/folder.md' });
  for (const key of ['source', 'target']) {
    for (const path of ['', '/Notes/a.md', '../Notes/f.md', 'Notes//a.md', 'Notes/./a.md', 'Notes/../a.md',
      'Notes2/f.md', 'Notes/missing.md', 'Notes/a.png', 'Notes/folder.md', 'Notes\\a.md', 'C:/Notes/a.md']) {
      const count = notices.length;
      await d.send({ [key]: path });
      assert.equal(notices.length, count + 1);
    }
  }
  await d.send({ source: d.target.path });
  await d.send({ vault: 'elsewhere' }, false);
  await d.send({ path: '/outside' });
  assert.equal(d.opened.length + d.writes.length + d.prompts.length + reads, 0);
  assert.equal(d.view(), undefined);
});

for (const [name, heading] of [['investment', '## 관련 개념'], ['basement', '## 관련 문서']]) {
  test(name + ' appends only a wiki link and description in the existing related section', async () => {
    const d = dashboard(name);
    d.source.body = ['---', 'key: value', '---', '본문', heading, '', '- [[Other]] — 설명', '', '## 출처', 'end'].join('\r\n');
    const before = d.source.body;
    await d.start();
    await d.send({}, false);
    await d.find('.pkm-add-connection-btn').click();
    assert.deepEqual(d.writes, [d.source]);
    assert.equal(d.source.body, before.replace(' — 설명', ' — 설명\r\n- [[대상 + 10%]] — ' + result.reason));
  });
}

test('a missing related section is created before wiki sources, ignoring fenced examples', async () => {
  const d = dashboard('investment');
  d.source.body = '~~~md\n## 관련 예시\n[[대상 + 10%]]\n~~~\n\n## 출처\nend';
  await d.start();
  await d.send();
  await d.find('.pkm-add-connection-btn').click();
  assert.equal(d.source.body, '~~~md\n## 관련 예시\n[[대상 + 10%]]\n~~~\n\n## 관련 문서\n\n- [[대상 + 10%]] — ' + result.reason + '\n\n## 출처\nend');
});

test('aliases, paths, anchors and late additions suppress writes inside the atomic transform', async () => {
  const d = dashboard();
  await d.start();
  for (const link of ['[[대상 + 10%|alias]]', '[[대상 + 10%#heading]]', '[[Notes/sub/대상 + 10%.md#^block|alias]]',
    '[[Notes/sub/대상 + 10%]]', '[alias](Notes/sub/대상%20+%2010%25.md#header)']) {
    await d.send();
    d.source.body = link;
    await d.find('.pkm-add-connection-btn').click();
    assert.equal(d.source.body, link);
    assert.match(notices.at(-1), /이미 연결/);
  }
  assert.equal(d.writes.length, 0);
});

test('switching notes during analysis leaves the original source visible and bound to the button', async () => {
  const d = dashboard();
  const pending = Promise.withResolvers();
  await d.start(() => pending.promise);
  await d.send();
  const button = d.find('.pkm-add-connection-btn');
  await button.click();
  assert.equal(d.writes.length, 0);
  await d.app.workspace.getLeaf().openFile(d.other);
  pending.resolve({ text: JSON.stringify(result) });
  await tick();
  assert.ok(d.find('.pkm-connection-source').text.includes(d.source.path));
  await d.find('.pkm-recommendation-title').click();
  assert.equal(d.opened.at(-1), d.target);
  await button.click();
  assert.deepEqual(d.writes, [d.source]);
  assert.equal(d.other.body, 'other text');
  assert.equal(d.prompts.length, 1);
});

test('a busy ranking and a stale model response cannot replace a newer dashboard pair', async () => {
  const d = dashboard();
  const ranking = Promise.withResolvers();
  const first = Promise.withResolvers();
  await d.start(req => req.prompt.includes('target text') ? first.promise : { text: JSON.stringify(result) });
  d.plugin.recommendNotesUseCase.execute = () => ranking.promise;
  void d.plugin.activateView();
  await tick();
  await d.send();
  assert.equal(d.find('.pkm-recommendation-title').text, d.target.basename);
  const old = d.find('.pkm-add-connection-btn');
  await d.send({ target: d.other.path });
  assert.equal(d.prompts.length, 2);
  first.resolve({ text: JSON.stringify({ ...result, reason: '이전 요청의 사유' }) });
  ranking.resolve({ success: false });
  await tick();
  assert.equal(d.find('.pkm-recommendation-title').text, d.other.basename);
  assert.equal(d.find('.pkm-connection-reason-text').text, result.reason);
  await old.listeners.click();
  assert.equal(d.writes.length, 0);
  await d.find('.pkm-add-connection-btn').click();
  assert.ok(d.source.body.includes('[[' + d.other.basename + ']]'));
});

test('failed, invalid and old fallback results cannot be written or cached and can be retried', async () => {
  const d = dashboard();
  const invalid = ['not JSON', '{}', { ...result, reason: '관련 주제로 연결됨' }, { ...result, reason: ' ' },
    { ...result, classification: 'invalid' }, { ...result, reason: '텍스트\n## new section' }];
  let attempts = 0;
  await d.start(async () => {
    if (!attempts++) throw new Error('offline');
    const value = invalid.shift() ?? result;
    return { text: typeof value === 'string' ? value : JSON.stringify(value) };
  });
  const service = d.plugin.connectionReasonService;
  await service.loadCache({ loadData: async () => ({ 'connection-reasons-cache': [{
    sourceNoteId: generateNoteId(d.source.path), targetNoteId: generateNoteId(d.target.path),
    createdAt: new Date().toISOString(), result: { ...result, reason: '관련 주제로 연결됨' },
  }] }) });
  await d.send();
  const button = d.find('.pkm-add-connection-btn');
  const failures = invalid.length + 1;
  for (let i = 0; i < failures; i++) {
    assert.equal(button.disabled, true);
    await button.listeners.click();
    assert.equal(d.writes.length, 0);
    assert.equal(service.getCacheStats().size, 0);
    assert.ok(d.find('.pkm-connection-error'));
    await d.text('다시 시도').click();
  }
  assert.equal(attempts, failures + 1);
  await button.click();
  assert.equal(d.writes.length, 1);
  assert.ok(d.source.body.endsWith(result.reason + '\n'));
});

test('missing provider can be fixed without discarding the selected pair', async () => {
  const d = dashboard();
  await d.start(null);
  await d.send();
  assert.equal(d.find('.pkm-add-connection-btn').disabled, true);
  assert.match(d.find('.pkm-connection-error').text, /API/);
  d.plugin.connectionReasonService.setProvider({ generateCompletion: async () => ({ text: JSON.stringify(result) }) });
  await d.text('다시 시도').click();
  assert.equal(d.find('.pkm-add-connection-btn').disabled, false);
});

test('an automatic file-open or layout restore never starts external analysis', async () => {
  const d = dashboard();
  await d.start();
  d.app.metadataCache.getFileCache = () => ({ frontmatter: { tags: ['shared'] } });
  await d.app.workspace.getRightLeaf().setViewState();
  await d.app.workspace.getLeaf().openFile(d.other);
  await tick();
  assert.equal(d.prompts.length, 0);
  assert.ok(d.text('사유 생성'));
  await d.text('사유 생성').click();
  assert.equal(d.prompts.length, 1);
  assert.equal(d.writes.length, 0);
});

test('file replacement, rename, folder change or unavailable atomic API prevents writing', async () => {
  for (const change of [
    d => { d.files[0] = new TFile(d.source.path, 'replacement'); },
    d => { d.target.path = 'Notes/new.md'; },
    d => { d.plugin.settings.zettelkastenFolder = 'elsewhere'; },
    d => { d.app.vault.process = undefined; },
    d => {
      const process = d.app.vault.process;
      d.app.vault.process = (file, fn) => { d.files.splice(1, 1); return process(file, fn); };
    },
  ]) {
    const d = dashboard();
    await d.start();
    await d.send();
    change(d);
    await d.find('.pkm-add-connection-btn').click();
    assert.equal(d.writes.length, 0);
    assert.equal(d.source.body, 'source text');
    assert.ok(notices.length);
  }
});

test('an identically named file elsewhere cannot redirect the new link or block it as a duplicate', async () => {
  const d = dashboard();
  d.files.unshift(new TFile('Notes/' + d.target.basename + '.md', 'decoy'));
  d.source.body = '### 🔗 연결된 노트\n\n- [[' + d.target.basename + ']] — other\n\n## Next';
  d.app.metadataCache.fileToLinktext = f => f.path.slice(0, -3);
  await d.start();
  await d.send();
  await d.find('.pkm-add-connection-btn').click();
  assert.deepEqual(d.writes, [d.source]);
  assert.ok(d.source.body.includes('other\n- [[Notes/sub/대상 + 10%]] • 적용 사례 — ' + result.reason + '\n\n## Next'));
});

test('an in-flight request cannot populate a closed view or start more work', async () => {
  const d = dashboard();
  const pending = Promise.withResolvers();
  await d.start(() => pending.promise);
  await d.send();
  await d.view().onClose();
  pending.resolve({ text: JSON.stringify(result) });
  await tick();
  assert.equal(d.view().contentEl.children.length, 0);
  assert.equal(d.prompts.length, 1);
  assert.equal(d.writes.length, 0);
  await d.plugin.onunload();
});

test('unsaved editor text is not overwritten and saving allows the same button to retry', async () => {
  const d = dashboard();
  await d.start();
  await d.send();
  const draft = 'draft not yet saved';
  const view = Object.assign(new host.MarkdownView(), { file: d.source,
    getMode: () => 'source', editor: { getValue: () => draft } });
  const leaves = d.app.workspace.getLeavesOfType;
  d.app.workspace.getLeavesOfType = type => type === 'markdown' ? [{ view }] : leaves(type);
  const button = d.find('.pkm-add-connection-btn');
  await button.click();
  assert.equal(d.writes.length, 0);
  assert.match(notices.at(-1), /저장 후/);
  d.source.body = draft;
  await button.click();
  assert.deepEqual(d.writes, [d.source]);
  assert.ok(d.source.body.startsWith(draft));
});

test('prefer a generic related section and unique basename even under absolute-link preferences', async () => {
  const d = dashboard('basement');
  d.source.body = '## 관련 도구\n- [[External]]\n\n## 관련 문서\n\n## 출처';
  d.app.metadataCache.fileToLinktext = f => f.path.slice(0, -3);
  await d.start();
  await d.send();
  await d.find('.pkm-add-connection-btn').click();
  assert.equal(d.source.body, '## 관련 도구\n- [[External]]\n\n## 관련 문서\n\n- [[대상 + 10%]] — ' + result.reason + '\n\n## 출처');
});

test('a deferred panel is revealed and the matching folder boundary is respected when ranking', async () => {
  const d = dashboard();
  await d.start();
  const { workspace, vault } = d.app;
  const outside = new TFile('Notes-old/out.md', 'out of scope');
  d.files.push(outside);
  const reads = [];
  vault.read = async f => { reads.push(f); return f.body; };
  d.app.metadataCache.getFileCache = () => ({ frontmatter: { tags: ['shared'] } });
  await workspace.getRightLeaf().setViewState();
  const leaf = workspace.getLeavesOfType('pkm-recommendations-view')[0];
  const view = leaf.view;
  leaf.view = {};
  workspace.revealLeaf = async () => { await tick(); leaf.view = view; };
  await d.send();
  assert.equal(d.find('.pkm-recommendation-title').text, d.target.basename);
  assert.ok(reads.includes(d.other));
  assert.equal(reads.includes(outside), false);
});

test('distinct targets with colliding embedding IDs never reuse one another’s reason', async () => {
  const d = dashboard();
  const a = new TFile('Notes/Aa.md', 'first body');
  const b = new TFile('Notes/BB.md', 'second body');
  assert.equal(generateNoteId(a.path), generateNoteId(b.path));
  d.files.push(a, b);
  await d.start(({ prompt }) => ({ text: JSON.stringify({ ...result,
    reason: prompt.includes('first body') ? '첫 번째 합성 사유' : '두 번째 합성 사유' }) }));
  await d.send({ target: a.path });
  await d.send({ target: b.path });
  assert.equal(d.find('.pkm-connection-reason-text').text, '두 번째 합성 사유');
});

test('unchanged inputs reuse saved reasons but edits require a new analysis', async () => {
  const d = dashboard();
  await d.start();
  await d.send();
  const service = d.plugin.connectionReasonService;
  let data;
  await service.saveCache({ loadData: async () => ({}), saveData: async saved => { data = saved; } });
  for (const file of [d.source, d.target]) {
    assert.ok(!JSON.stringify(data).includes(file.path));
    assert.ok(!JSON.stringify(data).includes(file.body));
  }
  service.clearCache();
  await service.loadCache({ loadData: async () => data });
  await d.send();
  assert.equal(d.prompts.length, 1);
  assert.equal(d.find('.pkm-connection-reason-text').text, result.reason);
  d.target.body = 'changed text';
  await d.send();
  assert.equal(d.prompts.length, 2);
  assert.ok(d.prompts[1].includes('changed text'));
});

test('wiki control documents are excluded before opening or analysis', async () => {
  const d = dashboard('investment');
  await d.start();
  for (const stem of ['index', 'log']) {
    const page = new TFile('01_Wiki/' + stem + '.md', 'control');
    d.files.push(page);
    await d.send({ source: page.path });
    await d.send({ target: page.path });
  }
  assert.equal(d.opened.length + d.writes.length + d.prompts.length, 0);
  assert.equal(notices.length, 4);
});
