const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { readFileSync } = require('node:fs');
const tick = () => new Promise(resolve => setImmediate(resolve));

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
  Plugin: class {}, PluginSettingTab: class {}, TFile, normalizePath: p => p,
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
  new Function('module', 'require', code)(mod, id => id === 'obsidian' ? host : require(id));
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
