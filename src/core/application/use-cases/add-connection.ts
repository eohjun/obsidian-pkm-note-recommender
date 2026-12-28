import { DuplicateLink, parseUnlinked, planConnection } from './connection-markdown.js';
import { MarkdownView, type App, type Editor, type MarkdownFileInfo, type TFile } from 'obsidian';
import { checkPair, isWiki, NoteError, type NotePair } from '../../adapters/obsidian/note-pair.js';
import { ConnectionClassification, type ConnectionClassificationProps } from '../../domain/value-objects/connection-classification.js';

export type AddConnectionRequest = NotePair & ConnectionClassificationProps;

export interface AddConnectionResponse {
  success: boolean;
  message: string;
  alreadyExists?: boolean;
}

export class AddConnectionUseCase {
  private readonly saving = new WeakMap<TFile, Promise<AddConnectionResponse>>();

  constructor(
    private readonly app: App,
    private readonly settings: { zettelkastenFolder: string },
    private readonly embeddedEditors: () => (MarkdownFileInfo | undefined)[] = () => [],
  ) {}

  private editorsFor(file: TFile): Editor[] {
    const { workspace } = this.app;
    const editors = new Set<Editor>();
    const collect = (info?: MarkdownFileInfo | null) => {
      if (info instanceof MarkdownView && info.getMode() !== 'source') return;
      if (info?.file === file && info.editor) editors.add(info.editor);
    };
    for (const { view } of workspace.getLeavesOfType('markdown')) {
      if (view instanceof MarkdownView) collect(view);
    }
    collect(workspace.activeEditor);
    this.embeddedEditors().forEach(collect);
    return [...editors];
  }

  // An early click checks only. A completion arriving during this read never
  // upgrades that click into permission to write the newly generated reason.
  async checkOnly(pair: NotePair): Promise<string> {
    const { vault, metadataCache } = this.app;
    try {
      checkPair(vault, this.settings.zettelkastenFolder, pair);
      const disk = await vault.read(pair.source.file);
      checkPair(vault, this.settings.zettelkastenFolder, pair);
      const contents = new Set([disk, ...this.editorsFor(pair.source.file).map(editor => editor.getValue())]);
      for (const content of contents) {
        parseUnlinked(content.replace(/\r\n/g, '\n'),
          path => metadataCache.getFirstLinkpathDest(path, pair.source.path) === pair.target.file);
      }
      return '분류와 사유를 확인한 뒤 다시 연결하세요.';
    } catch (error) {
      return error instanceof NoteError ? error.message : '기존 연결을 확인할 수 없습니다.';
    }
  }

  async execute(request: AddConnectionRequest): Promise<AddConnectionResponse> {
    // A second click can arrive before the first MarkdownView.save resolves.
    const file = request.source.file;
    const previous = this.saving.get(file);
    const current = previous ? previous.then(() => this.connect(request)) : this.connect(request);
    this.saving.set(file, current);
    try {
      return await current;
    } finally {
      if (this.saving.get(file) === current) this.saving.delete(file);
    }
  }

  private async connect(request: AddConnectionRequest): Promise<AddConnectionResponse> {
    const { source, target } = request;
    const { vault, metadataCache } = this.app;
    const verify = () => checkPair(vault, this.settings.zettelkastenFolder, request);
    try {
      verify();
      if (!vault.process) throw new NoteError('안전하게 연결하려면 Obsidian 1.1.0 이상이 필요합니다.');
      const connection = ConnectionClassification.create(request);
      if (connection.reason === '관련 주제로 연결됨' || /[\r\n]|\[\[|\]\(/.test(connection.reason)) {
        throw new NoteError('링크를 제외한 한 줄의 구체적인 사유를 입력하세요.');
      }
      const plan = (content: string) => {
        verify();
        const link = metadataCache.getFirstLinkpathDest(target.file.basename, source.path) === target.file
          ? target.file.basename : metadataCache.fileToLinktext(target.file, source.path, true);
        if (!link || /[\[\]#|\r\n]/.test(link) ||
            metadataCache.getFirstLinkpathDest(link, source.path) !== target.file) {
          throw new NoteError('대상 링크를 확인할 수 없습니다. 파일 이름과 색인을 확인하세요.');
        }
        const wiki = isWiki(vault, source.path);
        const detail = wiki ? `— ${connection.reason}` : connection.toMarkdownFormat();
        const line = `- [[${link}]] ${detail}`;
        return planConnection(content, line, wiki,
          path => metadataCache.getFirstLinkpathDest(path, source.path) === target.file);
      };
      if (this.editorsFor(source.file).length) {
        const disk = (await vault.read(source.file)).replace(/\r\n/g, '\n');
        const editors = this.editorsFor(source.file);
        if (!editors.length || editors.some(editor => editor.getValue().replace(/\r\n/g, '\n') !== disk)) {
          throw new NoteError('편집 중인 내용과 파일이 다릅니다. 저장 후 다시 연결하세요.');
        }
        // Saving one view does not wait for an independent buffer to reload.
        if (editors.length > 1) {
          throw new NoteError('같은 노트가 여러 편집기에 열려 있습니다. 한 곳만 남긴 뒤 연결하세요.');
        }
        const { workspace } = this.app;
        const view = [workspace.activeEditor, ...workspace.getLeavesOfType('markdown').map(leaf => leaf.view)]
          .find((v): v is MarkdownView => v instanceof MarkdownView && v.file === source.file &&
            v.getMode() === 'source' && v.editor === editors[0]);
        if (!view) throw new NoteError('저장할 편집기를 확인할 수 없습니다. 원본 노트를 편집 모드로 여세요.');
        const editor = view.editor;
        const content = editor.getValue();
        const edit = plan(content);
        editor.replaceRange(edit.text, editor.offsetToPos(edit.offset));
        const expected = content.slice(0, edit.offset) + edit.text + content.slice(edit.offset);
        if (editor.getValue() !== expected) {
          throw new NoteError('편집기에서 연결 결과를 확인할 수 없습니다. 원본을 확인하세요.');
        }
        await view.save();
        verify();
        if ((await vault.read(source.file)).replace(/\r\n/g, '\n') !== expected.replace(/\r\n/g, '\n')) {
          throw new NoteError('연결 저장 결과를 확인할 수 없습니다. 원본을 확인하세요.');
        }
      } else {
        await vault.process(source.file, content => {
          if (this.editorsFor(source.file).length) throw new NoteError('편집기가 열렸습니다. 다시 연결하세요.');
          const edit = plan(content);
          return content.slice(0, edit.offset) + edit.text + content.slice(edit.offset);
        });
      }
      return { success: true, message: `연결 추가됨: ${target.file.basename}` };
    } catch (error) {
      return {
        success: false,
        message: error instanceof NoteError ? error.message : '연결 추가 실패',
        alreadyExists: error instanceof DuplicateLink,
      };
    }
  }
}
