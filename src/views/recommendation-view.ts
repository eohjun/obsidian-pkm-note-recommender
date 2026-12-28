import { ItemView, Notice, type WorkspaceLeaf } from 'obsidian';
import type {
  RecommendNotesUseCase,
  RecommendationItem,
} from '../core/application/use-cases/recommend-notes.js';
import type { ConnectionReasonService, ConnectionReasonResult } from '../core/application/services/connection-reason-service.js';
import type { AddConnectionUseCase } from '../core/application/use-cases/add-connection.js';
import type { PKMPluginSettings } from '../core/adapters/obsidian/index.js';
import { checkPair, isWiki, NoteError, resolveNote, type NotePair, type NoteRef } from '../core/adapters/obsidian/note-pair.js';
import { ConnectionClassification, type ConnectionClassificationType } from '../core/domain/value-objects/connection-classification.js';
import { generateNoteId } from '../core/domain/utils/note-id.js';

export const VIEW_TYPE_RECOMMENDATIONS = 'pkm-recommendations-view';

export type StatusCallback = (status: 'ready' | 'loading' | 'error' | number) => void;

interface Session {
  source: NoteRef;
  pinned?: NoteRef;
  release?: HTMLButtonElement;
  list: HTMLElement;
}

interface Row {
  session: Session;
  pair: NotePair;
  detail: HTMLElement;
  button: HTMLButtonElement;
  reasons: HTMLElement;
  busy: boolean;
  editing?: boolean;
  added: boolean;
  connection?: ConnectionReasonResult;
}

export class RecommendationView extends ItemView {
  private current?: Session;
  private panel!: HTMLElement;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly recommendNotesUseCase: RecommendNotesUseCase,
    private readonly settings: PKMPluginSettings,
    private readonly onStatusChange?: StatusCallback,
    private readonly connectionReasonService?: ConnectionReasonService | null,
    private readonly addConnectionUseCase?: AddConnectionUseCase | null,
    private readonly openingPair: () => boolean = () => false,
  ) {
    super(leaf);
  }

  getViewType(): string { return VIEW_TYPE_RECOMMENDATIONS; }
  getDisplayText(): string { return 'Note Recommendations'; }
  getIcon(): string { return 'lightbulb'; }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass('pkm-recommendations-container');
    const header = this.contentEl.createEl('div', { cls: 'pkm-recommendations-header' });
    header.createEl('h4', { text: 'Related Notes' });
    const refresh = header.createEl('button', { cls: 'pkm-refresh-btn', text: '↻',
      attr: { 'aria-label': '현재 노트의 추천 새로고침' } });
    refresh.addEventListener('click', () => this.refresh(true));
    this.panel = this.contentEl.createEl('div', { cls: 'pkm-recommendations-content' });
    // Layout restoration alone must not initiate paid requests.
    this.message('현재 노트의 추천을 보려면 새로고침하세요.');
  }

  async onClose(): Promise<void> {
    this.current = undefined;
    this.contentEl.empty();
  }

  private message(text: string): void {
    this.panel.createEl('div', { cls: 'pkm-recommendations-message', text });
  }

  async refresh(force = false, automatic = false): Promise<void> {
    if (this.openingPair() || (automatic && this.current?.pinned)) return;
    const file = this.app.workspace.getActiveFile();
    try {
      if (!file) throw new NoteError('열려 있는 노트가 없습니다.');
      const source = resolveNote(this.app.vault, this.settings.zettelkastenFolder, file.path);
      if (force) this.connectionReasonService?.clearCacheForSource(generateNoteId(source.path));
      const pinned = force && this.current?.source.file === file ? this.current.pinned : undefined;
      if (pinned) checkPair(this.app.vault, this.settings.zettelkastenFolder, { source, target: pinned });
      await this.display(source, pinned, !automatic);
    } catch (error) {
      this.current = undefined;
      this.panel.empty();
      this.message(error instanceof NoteError ? error.message : '추천을 불러오지 못했습니다.');
      this.onStatusChange?.('error');
    }
  }

  showDashboardPair(pair: NotePair): void {
    checkPair(this.app.vault, this.settings.zettelkastenFolder, pair);
    void this.display(pair.source, pair.target, true);
  }

  private async display(source: NoteRef, pinned: NoteRef | undefined, explicit: boolean): Promise<void> {
    this.panel.empty();
    this.panel.createEl('div', { cls: 'pkm-connection-source', text: '기록할 노트 · ' + source.path });
    const session = { source, pinned, list: this.panel.createEl('ul', { cls: 'pkm-recommendations-list' }) };
    this.current = session;
    this.onStatusChange?.('loading');

    // The selected pair must work even without a ranking, index or matching tags.
    if (pinned) void this.analyze(this.renderRow(session, pinned));
    try {
      const response = await this.recommendNotesUseCase.execute({
        sourceNoteId: generateNoteId(source.path),
        maxResults: this.settings.maxRecommendations,
        useGraphConnections: this.settings.useGraphConnections,
        useSemanticSimilarity: this.settings.useSemanticSimilarity,
        semanticThreshold: this.settings.llm.semanticThreshold,
        minScore: this.settings.minScore,
      });
      if (this.current !== session) return;
      if (!response.success) throw new Error('Ranking unavailable');

      const rows: Row[] = [];
      for (const rec of response.recommendations) {
        if (rec.filePath === pinned?.path || rec.filePath === source.path) continue;
        let target;
        try {
          target = resolveNote(this.app.vault, this.settings.zettelkastenFolder, rec.filePath);
        } catch {
          continue; // Stale or out-of-scope index entry.
        }
        rows.push(this.renderRow(session, target, rec));
      }
      const count = rows.length + (pinned ? 1 : 0);
      if (!count) this.message('관련 노트를 찾지 못했습니다.');
      this.onStatusChange?.(count);
      // A dashboard click requests analysis of just the selected pair.
      if (explicit && !pinned && this.connectionReasonService?.isReady()) {
        for (const row of rows) {
          if (this.current !== session) break;
          if (!row.connection && !row.busy) await this.analyze(row);
        }
      }
    } catch {
      if (this.current !== session) return;
      this.message('다른 추천을 불러오지 못했습니다.');
      this.onStatusChange?.(pinned ? 1 : 'error');
    }
  }

  private renderRow(session: Session, target: NoteRef, rec?: RecommendationItem): Row {
    const item = session.list.createEl('li', { cls: 'pkm-recommendation-item' });
    if (!rec) {
      item.createEl('strong', { cls: 'pkm-dashboard-label', text: '대시보드에서 고른 후보' });
      session.release = item.createEl('button', { text: '고정 해제' });
      session.release.addEventListener('click', () => {
        if (this.current !== session) return;
        session.pinned = undefined;
        void this.refresh(false, true);
      });
    }
    const header = item.createEl('div', { cls: 'pkm-recommendation-header' });
    const title = header.createEl('a', {
      cls: 'pkm-recommendation-title', text: target.file.basename, attr: { title: target.path },
    });
    title.addEventListener('click', async () => {
      if (this.current !== session) return;
      try {
        checkPair(this.app.vault, this.settings.zettelkastenFolder, { source: session.source, target });
        await this.app.workspace.getLeaf().openFile(target.file);
      } catch {
        new Notice('대상 노트를 열 수 없습니다.');
      }
    });
    if (rec) {
      const level = rec.score >= 0.7 ? 'high' : rec.score >= 0.4 ? 'medium' : 'low';
      header.createEl('span', { cls: 'pkm-recommendation-score pkm-score-' + level,
        text: Math.round(rec.score * 100) + '%' });
    }
    const button = header.createEl('button', { cls: 'pkm-add-connection-btn', text: '연결',
      attr: { 'aria-label': '연결 추가' } });
    const detail = item.createEl('div', { cls: 'pkm-recommendation-connection' });
    const reasons = item.createEl('div', { cls: 'pkm-recommendation-reasons' });
    for (const reason of rec?.reasons ?? []) {
      reasons.createEl('span', { cls: 'pkm-recommendation-reason', text: reason });
    }
    const row: Row = { session, pair: { source: session.source, target }, button, detail, reasons,
      busy: false, added: false };
    button.addEventListener('click', () => this.add(row));
    this.analysisButton(row);
    return row;
  }

  private analysisButton(row: Row, error?: string): void {
    row.button.disabled = !this.addConnectionUseCase;
    row.detail.empty();
    if (error) row.detail.createEl('span', { cls: 'pkm-connection-error', text: error });
    row.detail.createEl('button', { text: error ? '다시 시도' : '사유 생성' })
      .addEventListener('click', () => this.analyze(row));
    row.detail.createEl('button', { text: '직접 입력' })
      .addEventListener('click', () => this.edit(row, error));
  }

  private async analyze(row: Row): Promise<void> {
    if (row.session !== this.current || row.busy || row.editing || row.connection) return;
    const service = this.connectionReasonService;
    if (!service?.isReady()) {
      this.analysisButton(row, '의미 분석 설정과 API 키를 확인하세요.');
      return;
    }
    row.busy = true;
    row.detail.empty();
    row.detail.createEl('span', { cls: 'pkm-connection-spinner', text: '분석 중...' });
    const { source, target } = row.pair;
    const verify = () => checkPair(this.app.vault, this.settings.zettelkastenFolder, row.pair);
    try {
      verify();
      const [from, to] = await Promise.all([source, target].map(ref => this.app.vault.cachedRead(ref.file)));
      if (row.session !== this.current) return;
      verify();
      if (!from.trim() || !to.trim()) throw new NoteError('노트 본문이 비어 있습니다.');
      const result = await service.generateConnectionReason(
        generateNoteId(source.path), source.file.basename, from,
        generateNoteId(target.path), target.file.basename, to,
        () => {
          verify();
          return row.session === this.current && !this.openingPair();
        },
      );
      if (row.session !== this.current) return;
      verify();
      row.connection = { ...result };
      row.reasons.addClass('pkm-reasons-hidden');
      this.showReason(row);
    } catch (error) {
      if (row.session === this.current) {
        this.analysisButton(row, error instanceof NoteError ? error.message : '분류와 사유 생성에 실패했습니다.');
      }
    } finally {
      row.busy = false;
    }
  }

  private showReason(row: Row): void {
    const { connection, detail } = row;
    if (!connection) return;
    detail.empty();
    const classes: Record<ConnectionClassificationType, string> = {
      '상위 맥락': 'context', '보충 설명': 'supplementary', '적용 사례': 'application',
      '비판 관점': 'critical', '연결 직관': 'intuitive',
    };
    detail.createEl('span', { cls: 'pkm-classification-badge pkm-classification-' + classes[connection.classification],
      text: connection.classification });
    detail.createEl('span', { cls: 'pkm-connection-reason-text', text: connection.reason });
    row.button.disabled = row.added || !this.addConnectionUseCase;
    if (!row.added) {
      detail.createEl('button', { text: '수정' }).addEventListener('click', () => this.edit(row));
    }
  }

  private edit(row: Row, error?: string): void {
    const { connection, detail } = row;
    if (row.busy || row.added || row.session !== this.current) return;
    row.editing = true;
    detail.empty();
    const form = detail.createEl('div', { cls: 'pkm-reason-editor' });
    const select = form.createEl('select', { attr: { 'aria-label': '연결 분류' } });
    if (!connection) select.createEl('option', { text: '분류 선택', attr: { value: '' } });
    for (const value of ConnectionClassification.getValidTypes()) select.createEl('option', { text: value });
    select.value = connection?.classification ?? '';
    if (isWiki(this.app.vault, row.pair.source.path)) {
      form.createEl('small', { text: '위키에는 분류를 제외하고 사유만 기록합니다.' });
    }
    const input = form.createEl('textarea', { attr: { 'aria-label': '연결 사유', maxlength: '300' } });
    input.value = connection?.reason ?? '';
    row.button.disabled = true;
    form.createEl('button', { text: '적용' }).addEventListener('click', () => {
      if (!ConnectionClassification.isValidClassificationType(select.value) || !input.value.trim()) {
        new Notice('분류와 사유를 입력하세요.');
        return;
      }
      row.editing = false;
      row.reasons.addClass('pkm-reasons-hidden');
      row.connection = { classification: select.value, reason: input.value.trim() };
      this.showReason(row);
    });
    form.createEl('button', { text: '취소' }).addEventListener('click', () => {
      row.editing = false;
      if (connection) this.showReason(row);
      else this.analysisButton(row, error);
    });
  }

  private async add(row: Row): Promise<void> {
    if (row.session !== this.current || row.added || row.button.disabled || !this.addConnectionUseCase) return;
    if (!row.connection) {
      const message = await this.addConnectionUseCase.checkOnly(row.pair);
      if (row.session === this.current) new Notice(message);
      return;
    }
    if (row.busy) return;
    row.busy = true;
    row.button.disabled = true;
    try {
      const result = await this.addConnectionUseCase.execute({ ...row.pair, ...row.connection });
      new Notice(result.message);
      row.added = result.success;
      if ((row.added || result.alreadyExists) && row.session.pinned === row.pair.target) {
        row.session.pinned = undefined;
        if (row.session.release) row.session.release.hidden = true;
      }
      if (row.added) {
        row.button.addClass('pkm-add-btn-disabled');
        row.button.setText('연결됨');
      }
    } finally {
      row.busy = false;
      row.button.disabled = row.added;
      if (row.added && this.current === row.session) this.showReason(row);
    }
  }
}
