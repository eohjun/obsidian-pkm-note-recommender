/**
 * PKM Note Recommender - Obsidian Plugin
 *
 * Provides note recommendations based on tags, graph connections, and semantic similarity.
 */

import { ViewPlugin, type EditorView } from '@codemirror/view';
import { Plugin, Notice, editorInfoField, type ObsidianProtocolData } from 'obsidian';
import { checkPair, NoteError, resolvePair, type NotePair } from './core/adapters/obsidian/note-pair.js';
import { RecommendNotesUseCase } from './core/application/use-cases/recommend-notes.js';
import { GetNoteContextUseCase } from './core/application/use-cases/get-note-context.js';
import { VaultEmbeddingService } from './core/application/services/vault-embedding-service.js';
import { ConnectionReasonService } from './core/application/services/connection-reason-service.js';
import { AddConnectionUseCase } from './core/application/use-cases/add-connection.js';
import {
  VaultAdapter,
  CommandAdapter,
  SettingsAdapter,
  PKMSettingTab,
  type PKMPluginSettings,
} from './core/adapters/obsidian/index.js';
import { VaultEmbeddingsReader } from './core/adapters/storage/vault-embeddings-reader.js';
import { createLLMProvider } from './core/adapters/llm/index.js';
import { RecommendationView, VIEW_TYPE_RECOMMENDATIONS } from './views/recommendation-view.js';

export default class PKMNoteRecommenderPlugin extends Plugin {
  settings!: PKMPluginSettings;

  private vaultAdapter!: VaultAdapter;
  private commandAdapter!: CommandAdapter;
  private settingsAdapter!: SettingsAdapter;
  private recommendNotesUseCase!: RecommendNotesUseCase;
  private getNoteContextUseCase!: GetNoteContextUseCase;
  private vaultEmbeddingsReader: VaultEmbeddingsReader | null = null;
  private vaultEmbeddingService: VaultEmbeddingService | null = null;
  private connectionReasonService!: ConnectionReasonService;
  private addConnectionUseCase: AddConnectionUseCase | null = null;
  private statusBarItem: HTMLElement | null = null;
  private readonly editors = new Set<EditorView>();
  private layoutReady = false;
  private stopped = false;
  private readonly requests: ObsidianProtocolData[] = [];
  private pendingPair?: NotePair;
  private selection = 0;
  private openingPair = false;
  private openingView?: Promise<RecommendationView>;

  async onload(): Promise<void> {
    console.info('Loading PKM Note Recommender plugin');

    // Register before the first await so a cold-start URI survives initialization.
    this.registerObsidianProtocolHandler('pkm-recommend', params => {
      this.requests.push(params);
      return this.openRequests();
    });

    await this.initializeSettings();
    this.initializeAdapters();
    this.initializeUseCases();
    await this.initializeEmbeddingService();
    await this.initializeConnectionServices();

    this.registerView(
      VIEW_TYPE_RECOMMENDATIONS,
      (leaf) => new RecommendationView(
        leaf,
        this.recommendNotesUseCase,
        this.settings,
        (status) => this.updateStatusBar(status),
        this.connectionReasonService,
        this.addConnectionUseCase,
        () => this.stopped || this.openingPair,
      ),
    );

    this.registerCommands();
    this.registerEventHandlers();

    this.addRibbonIcon('lightbulb', 'Show Note Recommendations', () => {
      void this.activateView();
    });

    this.statusBarItem = this.addStatusBarItem();
    this.updateStatusBar('ready');

    this.addSettingTab(new PKMSettingTab(this.app, this, this.settingsAdapter));
    this.app.workspace.onLayoutReady(() => {
      this.layoutReady = true;
      void this.openRequests();
    });
  }

  async onunload(): Promise<void> {
    console.info('Unloading PKM Note Recommender plugin');

    this.stopped = true;
    this.requests.length = 0;
    this.pendingPair = undefined;
    this.editors.clear();
    // Save connection reason cache before unload
    if (this.connectionReasonService) {
      await this.connectionReasonService.saveCache(this);
    }

    // Clean up references to prevent memory leaks
    this.vaultEmbeddingsReader = null;
    this.vaultEmbeddingService = null;
    this.addConnectionUseCase = null;
    this.statusBarItem = null;
  }

  private async initializeSettings(): Promise<void> {
    this.settingsAdapter = new SettingsAdapter(this);
    await this.settingsAdapter.loadSettings();
    this.settings = this.settingsAdapter.getSettings();

    this.settingsAdapter.onChange(async () => {
      const wasEnabled = this.settings.useSemanticSimilarity;
      // Existing sidebar views retain this object.
      Object.assign(this.settings, this.settingsAdapter.getSettings());
      this.vaultAdapter?.setBasePath(this.settings.zettelkastenFolder);
      this.updateConnectionProvider();
      if (wasEnabled !== this.settings.useSemanticSimilarity) {
        await this.reinitializeEmbeddingService();
      } else {
        this.vaultEmbeddingService?.setConfig({
          similarityThreshold: this.settings.llm.semanticThreshold,
          maxRecommendations: this.settings.maxRecommendations,
        });
      }
    });
  }

  private initializeAdapters(): void {
    this.vaultAdapter = new VaultAdapter(this.app, this.settings.zettelkastenFolder);
    this.commandAdapter = new CommandAdapter(this.app, this);
  }

  private initializeUseCases(): void {
    const nullGraphRepo = {
      findNodeById: async () => null,
      findConnectedNodes: async () => [],
      findNodesByTags: async () => [],
      findNodes: async () => [],
      getAllNodes: async () => [],
      getAllEdges: async () => [],
      getStats: async () => ({
        nodeCount: 0,
        edgeCount: 0,
        averageDegree: 0,
        maxDegree: 0,
        generatedAt: new Date(),
      }),
      saveNode: async () => { throw new Error('NullGraphRepository: Cannot save nodes'); },
      addEdge: async () => false,
      removeEdge: async () => false,
      deleteNode: async () => false,
      nodeExists: async () => false,
      reload: async () => {},
    };

    this.recommendNotesUseCase = new RecommendNotesUseCase(
      this.vaultAdapter,
      nullGraphRepo,
    );

    this.getNoteContextUseCase = new GetNoteContextUseCase(
      this.vaultAdapter,
      nullGraphRepo,
    );
  }

  private async initializeEmbeddingService(): Promise<void> {
    if (!this.settings.useSemanticSimilarity) {
      console.info('Semantic similarity disabled, skipping embedding service initialization');
      return;
    }

    try {
      // Use shared Vault Embeddings data (from 09_Embedded/ folder)
      const reader = new VaultEmbeddingsReader(this.app, {
        storagePath: '09_Embedded',
        embeddingsFolder: 'embeddings',
      });
      this.vaultEmbeddingsReader = reader;
      await reader.initialize();
      if (this.vaultEmbeddingsReader !== reader) return;

      if (!reader.isAvailable()) {
        console.warn('Vault Embeddings not available. Install Vault Embeddings plugin and run "Embed All Notes".');
        new Notice('PKM Recommender: Vault Embeddings not available. Install and run "Embed All Notes" for semantic recommendations.');
        return;
      }

      this.vaultEmbeddingService = new VaultEmbeddingService(
        this.vaultEmbeddingsReader,
        {
          similarityThreshold: this.settings.llm.semanticThreshold,
          maxRecommendations: this.settings.maxRecommendations,
        },
      );

      // Connect embedding service to use case
      this.recommendNotesUseCase.setEmbeddingService(this.vaultEmbeddingService);

      const stats = await this.vaultEmbeddingService.getStats();
      console.info(`Vault Embedding service initialized: ${stats.totalEmbeddings} embeddings from ${stats.model}`);
    } catch (error) {
      console.error('Failed to initialize embedding service:', error);
      new Notice('PKM Recommender: Failed to initialize embedding service. Check console for details.');
    }
  }

  private async initializeConnectionServices(): Promise<void> {
    // Initialize ConnectionReasonService (always create, but provider may be null)
    this.connectionReasonService = new ConnectionReasonService();
    await this.connectionReasonService.loadCache(this);

    this.updateConnectionProvider();

    // Initialize AddConnectionUseCase
    this.addConnectionUseCase = new AddConnectionUseCase(this.app, this.settings, () =>
      Array.from(this.editors, view => view.state.field(editorInfoField, false)),
    );
    console.info('AddConnectionUseCase initialized');
  }

  private getApiKeyForProvider(): string {
    switch (this.settings.llm.provider) {
      case 'openai':
        return this.settings.llm.openaiApiKey;
      case 'gemini':
        return this.settings.llm.geminiApiKey;
      case 'anthropic':
        return this.settings.llm.anthropicApiKey;
      default:
        return '';
    }
  }

  /**
   * Reinitialize embedding service when settings change
   */
  async reinitializeEmbeddingService(): Promise<void> {
    this.vaultEmbeddingService = null;
    this.vaultEmbeddingsReader = null;
    this.recommendNotesUseCase.setEmbeddingService(null);
    await this.initializeEmbeddingService();
  }

  private updateConnectionProvider(): void {
    const apiKey = this.getApiKeyForProvider();
    if (apiKey && this.settings.useSemanticSimilarity) {
      try {
        const selectedModel = this.settings.llm.completionModels?.[this.settings.llm.provider];
        const provider = createLLMProvider(this.settings.llm.provider, {
          apiKey,
          completionModel: selectedModel,
        });
        this.connectionReasonService.setProvider(provider);
      } catch (error) {
        console.error('Failed to reinitialize ConnectionReasonService LLM provider:', error);
        this.connectionReasonService.setProvider(null);
      }
    } else {
      this.connectionReasonService.setProvider(null);
    }
  }

  private registerCommands(): void {
    this.addCommand({
      id: 'pkm-show-recommendations',
      name: 'Show note recommendations',
      callback: () => { void this.activateView(); },
    });

    this.addCommand({
      id: 'pkm-refresh-recommendations',
      name: 'Refresh note recommendations',
      callback: () => { this.refreshRecommendations(true); },
    });

    this.addCommand({
      id: 'pkm-refresh-embeddings',
      name: 'Refresh embeddings from Vault Embeddings',
      callback: () => { void this.refreshEmbeddings(); },
    });

    this.addCommand({
      id: 'pkm-embedding-stats',
      name: 'Show embedding statistics',
      callback: () => { void this.showEmbeddingStats(); },
    });
  }

  private async refreshEmbeddings(): Promise<void> {
    if (!this.vaultEmbeddingService && this.settings.useSemanticSimilarity) {
      await this.initializeEmbeddingService();
      if (this.vaultEmbeddingService) await this.showEmbeddingStats();
      return;
    }
    if (!this.vaultEmbeddingService) {
      new Notice('Vault Embeddings not available. Install Vault Embeddings plugin first.');
      return;
    }

    try {
      await this.vaultEmbeddingService.refresh();
      const stats = await this.vaultEmbeddingService.getStats();
      new Notice(`Embeddings refreshed: ${stats.totalEmbeddings} embeddings indexed`);
    } catch (error) {
      console.error('Failed to refresh embeddings:', error);
      new Notice(`Failed to refresh embeddings: ${(error as Error).message}`);
    }
  }

  private async showEmbeddingStats(): Promise<void> {
    if (!this.vaultEmbeddingService) {
      new Notice('Vault Embeddings not available. Install Vault Embeddings plugin first.');
      return;
    }

    try {
      const stats = await this.vaultEmbeddingService.getStats();
      new Notice(
        `Embedding Statistics (from Vault Embeddings):\n` +
        `Source: ${stats.provider}\n` +
        `Model: ${stats.model}\n` +
        `Total embeddings: ${stats.totalEmbeddings}\n` +
        `Cached size: ${(stats.storageSize / 1024).toFixed(1)}KB`,
      );
    } catch (error) {
      console.error('Failed to get embedding stats:', error);
      new Notice(`Failed to get stats: ${(error as Error).message}`);
    }
  }

  private registerEventHandlers(): void {
    // Embedded editors (e.g. Canvas cards) need not have a Markdown leaf.
    this.registerEditorExtension(ViewPlugin.define(view => {
      this.editors.add(view);
      return { destroy: () => { this.editors.delete(view); } };
    }));
    this.registerEvent(this.app.workspace.on('file-open', file => {
      for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_RECOMMENDATIONS)) {
        if (leaf.view instanceof RecommendationView) leaf.view.updateSourceLabel();
      }
      if (this.settings.autoShowRecommendations && !this.openingPair && file &&
          file.path.startsWith(this.settings.zettelkastenFolder.replace(/\/+$/, '') + '/') &&
          file.extension === 'md' && /^\d{12}/.test(file.basename)) {
        this.refreshRecommendations(false, true);
      }
    }));
  }

  private async openRequests(): Promise<void> {
    if (!this.layoutReady || this.stopped) return;
    const { vault, workspace } = this.app;
    // Coalesce only validated selections, including arrivals during openFile/revealLeaf.
    for (const params of this.requests.splice(0)) {
      try {
        // Desktop consumes vault during routing. Other hosts may forward it.
        if ('path' in params || (params.vault !== undefined && params.vault !== vault.getName())) {
          throw new NoteError('볼트 지정이 올바르지 않습니다.');
        }
        this.pendingPair = resolvePair(vault, this.settings.zettelkastenFolder, params.source, params.target);
        this.selection++;
      } catch (error) {
        new Notice(error instanceof NoteError ? error.message : '지정한 노트를 확인할 수 없습니다.');
      }
    }
    if (this.openingPair) return;
    this.openingPair = true;
    try {
      while (this.pendingPair && !this.stopped) {
        const pair = this.pendingPair;
        this.pendingPair = undefined;
        try {
          checkPair(vault, this.settings.zettelkastenFolder, pair);
          await workspace.getLeaf().openFile(pair.source.file);
          if (this.pendingPair || this.stopped) continue;
          const view = await this.getView();
          if (!this.pendingPair && !this.stopped) view.showDashboardPair(pair);
        } catch (error) {
          new Notice(error instanceof NoteError ? error.message : '노트 또는 추천 패널을 열 수 없습니다.');
        }
      }
    } finally {
      this.openingPair = false;
    }
  }

  private getView(): Promise<RecommendationView> {
    this.openingView ??= this.revealView().finally(() => { this.openingView = undefined; });
    return this.openingView;
  }

  private async revealView(): Promise<RecommendationView> {
    const { workspace } = this.app;
    const existing = workspace.getLeavesOfType(VIEW_TYPE_RECOMMENDATIONS)[0];
    const leaf = existing ?? workspace.getRightLeaf(false);
    if (!leaf) throw new NoteError('추천 패널을 열 수 없습니다.');
    if (!existing) await leaf.setViewState({ type: VIEW_TYPE_RECOMMENDATIONS, active: true });
    await workspace.revealLeaf(leaf);
    if (!(leaf.view instanceof RecommendationView)) throw new NoteError('추천 패널을 불러올 수 없습니다.');
    return leaf.view;
  }

  async activateView(): Promise<void> {
    if (this.openingPair || this.stopped) return;
    const selection = this.selection;
    try {
      const view = await this.getView();
      if (selection === this.selection) await view.refresh();
    } catch {
      new Notice('추천 패널을 열 수 없습니다.');
    }
  }

  refreshRecommendations(forceRefresh = false, automatic = false): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_RECOMMENDATIONS)) {
      if (leaf.view instanceof RecommendationView) void leaf.view.refresh(forceRefresh, automatic);
    }
  }

  updateStatusBar(status: 'ready' | 'loading' | 'error' | number): void {
    if (!this.statusBarItem) return;

    let text: string;
    let tooltip: string;

    switch (status) {
      case 'ready':
        text = '💡 PKM';
        tooltip = 'PKM Note Recommender - Ready';
        break;
      case 'loading':
        text = '💡 ...';
        tooltip = 'PKM Note Recommender - Loading recommendations...';
        break;
      case 'error':
        text = '💡 ⚠️';
        tooltip = 'PKM Note Recommender - Error loading recommendations';
        break;
      default:
        text = `💡 ${status}`;
        tooltip = `PKM Note Recommender - ${status} related notes found`;
        break;
    }

    this.statusBarItem.setText(text);
    this.statusBarItem.setAttribute('aria-label', tooltip);
  }

}
