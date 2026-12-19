const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

function load(entry, obsidian = {}) {
  const { outputFiles } = buildSync({
    entryPoints: [entry], bundle: true, write: false,
    platform: 'node', format: 'cjs', external: ['obsidian'],
  });
  const mod = { exports: {} };
  const resolve = id => id === 'obsidian' ? obsidian : require(id);
  new Function('module', 'require', outputFiles[0].text)(mod, resolve);
  return mod.exports;
}

async function setup(index) {
  const reads = [];
  const { default: Plugin } = load('src/main.ts', {
    Plugin: class {}, ItemView: class {}, PluginSettingTab: class {},
    Notice: class {}, TFile: class {}, normalizePath: p => p,
  });
  const plugin = new Plugin();
  plugin.loadData = async () => ({ llm: { completionModels: { openai: 'gpt-5.4-mini' } } });
  plugin.saveData = async () => {};
  plugin.app = { vault: { getAbstractFileByPath: () => null, adapter: {
    exists: async () => !!index,
    read: async path => {
      reads.push(path);
      if (!index) throw new Error('missing');
      return JSON.stringify(index);
    },
  } } };
  await plugin.initializeSettings();
  plugin.recommendNotesUseCase = { setEmbeddingService() {} };
  await plugin.initializeEmbeddingService();
  await plugin.initializeConnectionServices();
  return { plugin, reads };
}

test('keep the embedding index across API key edits and apply the saved model', async () => {
  const { plugin, reads } = await setup({ model: 'test', notes: { a: {}, b: {} } });
  const service = plugin.vaultEmbeddingService;
  const sidebarSettings = plugin.settings;
  await plugin.settingsAdapter.updateSettings({ maxRecommendations: 7 });
  assert.equal(sidebarSettings.maxRecommendations, 7);
  for (const openaiApiKey of ['f', 'fi', 'fix']) {
    await plugin.settingsAdapter.updateSettings({ llm: { ...plugin.settings.llm, openaiApiKey } });
  }
  assert.equal(reads.length, 1);
  assert.equal(plugin.vaultEmbeddingService, service);
  assert.equal((await service.getStats()).totalEmbeddings, 2);
  assert.equal(plugin.connectionReasonService.provider.completionModel, 'gpt-5.4-mini');
  await plugin.settingsAdapter.resetToDefaults();
  assert.equal(plugin.connectionReasonService.isReady(), false);
  await plugin.settingsAdapter.updateSettings({ useSemanticSimilarity: false });
  assert.equal(plugin.vaultEmbeddingService, null);
});

test('a missing index does not become a ready service', async () => {
  const { plugin } = await setup(null);
  assert.equal(plugin.vaultEmbeddingService, null);
});

test('validate Claude credentials with Anthropic and keep Voyage embeddings separate', async () => {
  const requests = [];
  const { createLLMProvider, validateApiKeyFormat } = load('src/core/adapters/llm/index.ts', {
    requestUrl: async request => {
      requests.push(request);
      return { status: 200, json: { data: [], content: [{ type: 'text', text: 'ok' }] } };
    },
  });
  const apiKey = 'sk-ant-fixture';
  assert.equal(validateApiKeyFormat('anthropic', apiKey), true);
  assert.equal(validateApiKeyFormat('anthropic', 'pa-fixture'), false);
  const provider = createLLMProvider('anthropic', { apiKey });
  assert.equal(await provider.validateApiKey(), true);
  assert.equal(requests[0].url, 'https://api.anthropic.com/v1/models');
  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].headers['x-api-key'], apiKey);
  await provider.generateCompletion({ prompt: 'test' });
  assert.equal(requests[1].url, 'https://api.anthropic.com/v1/messages');
  await assert.rejects(provider.generateEmbedding({ text: 'test' }));
  assert.equal(requests.length, 2);
});

test('Gemini completions retain the configured endpoint and saved model', async () => {
  let request;
  const { GeminiAdapter } = load('src/core/adapters/llm/gemini-adapter.ts', {
    requestUrl: async options => {
      request = options;
      return { status: 200, json: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } };
    },
  });
  const adapter = new GeminiAdapter({
    apiKey: 'fixture', baseUrl: 'https://example.invalid', completionModel: 'gemini-2.5-pro',
  });
  const response = await adapter.generateCompletion({ prompt: 'test' });
  assert.equal(response.text, 'ok');
  assert.equal(request.url, 'https://example.invalid/models/gemini-2.5-pro:generateContent?key=fixture');
});

test('use the host Markdown view class to get a command selection', () => {
  class MarkdownView {}
  const { CommandAdapter } = load('src/core/adapters/obsidian/command-adapter.ts', { MarkdownView });
  const adapter = new CommandAdapter({ workspace: {
    getActiveFile: () => null,
    getActiveViewOfType: type => {
      assert.equal(type, MarkdownView);
      return { editor: { getSelection: () => 'selection' } };
    },
  } }, {});
  assert.equal(adapter.getCurrentContext().selection, 'selection');
});
