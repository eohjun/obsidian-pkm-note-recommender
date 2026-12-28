import { MarkdownView, type App, type MetadataCache } from 'obsidian';
import { checkPair, isWiki, NoteError, type NotePair } from '../../adapters/obsidian/note-pair.js';
import { ConnectionClassification, type ConnectionClassificationProps } from '../../domain/value-objects/connection-classification.js';

export type AddConnectionRequest = NotePair & ConnectionClassificationProps;

export interface AddConnectionResponse {
  success: boolean;
  message: string;
  alreadyExists?: boolean;
}

const CONNECTED = '### 🔗 연결된 노트';

class DuplicateLink extends NoteError {}

export class AddConnectionUseCase {
  constructor(private readonly app: App, private readonly settings: { zettelkastenFolder: string }) {}

  async execute(request: AddConnectionRequest): Promise<AddConnectionResponse> {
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
      await vault.process(source.file, content => {
        verify();
        for (const { view } of this.app.workspace.getLeavesOfType('markdown')) {
          if (view instanceof MarkdownView && view.file === source.file && view.getMode() === 'source' &&
              view.editor.getValue().replace(/\r\n/g, '\n') !== content.replace(/\r\n/g, '\n')) {
            throw new NoteError('편집 중인 내용과 파일이 다릅니다. 저장 후 다시 연결하세요.');
          }
        }
        const link = metadataCache.getFirstLinkpathDest(target.file.basename, source.path) === target.file
          ? target.file.basename : metadataCache.fileToLinktext(target.file, source.path, true);
        if (!link || /[\[\]#|\r\n]/.test(link) ||
            metadataCache.getFirstLinkpathDest(link, source.path) !== target.file) {
          throw new NoteError('대상 링크를 확인할 수 없습니다. 파일 이름과 색인을 확인하세요.');
        }
        const wiki = isWiki(vault, source.path);
        const detail = wiki ? `— ${connection.reason}` : connection.toMarkdownFormat();
        const line = `- [[${link}]] ${detail}`;
        return insertConnection(content, line, wiki, request, metadataCache);
      });
      return { success: true, message: '연결을 추가했습니다.' };
    } catch (error) {
      return {
        success: false,
        message: error instanceof NoteError ? error.message : '연결을 추가하지 못했습니다.',
        alreadyExists: error instanceof DuplicateLink,
      };
    }
  }
}

function linksToTarget(line: string, { source, target }: NotePair, cache: MetadataCache): boolean {
  for (const match of line.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]|\]\(([^)]+)\)/g)) {
    let path = match[1] ?? match[2].split('#')[0];
    if (!match[1]) {
      try { path = decodeURIComponent(path); } catch { continue; }
    }
    if (cache.getFirstLinkpathDest(path.trim(), source.path) === target.file) return true;
  }
  return false;
}

// Scan the current text inside Vault.process. Cached heading offsets can be stale.
function insertConnection(content: string, line: string, wiki: boolean, pair: NotePair, cache: MetadataCache): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let frontmatter = lines[0]?.trim() === '---';
  let trailingRule = -1;
  let fence = '';
  let section = -1;
  let genericSection = false;
  let before = -1;
  let lastLink = -1;
  let inSection = false;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trimEnd();
    if (frontmatter) {
      if (i > 0 && text === '---') frontmatter = false;
      if (linksToTarget(text, pair, cache)) throw new DuplicateLink('이미 연결된 노트입니다.');
      continue;
    }
    if (fence) {
      const end = text.trimStart();
      if (end.startsWith(fence) && /^[`]+$|^~+$/.test(end)) fence = '';
      continue;
    }
    const marker = text.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (text) trailingRule = text === '---' ? i : -1;
    if (linksToTarget(text.replace(/`[^`]*`/g, ''), pair, cache)) {
      throw new DuplicateLink('이미 연결된 노트입니다.');
    }
    if (/^#{1,6}\s/.test(text)) {
      inSection = false;
      const generic = wiki && /^##\s+관련\s+(개념|문서|항목|페이지|주제)$/.test(text);
      const related = wiki ? /^##\s+관련\s+/.test(text) : text === CONNECTED;
      if ((section < 0 && related) || (!genericSection && generic)) {
        genericSection = generic;
        section = i;
        lastLink = -1;
        inSection = true;
      }
      if (before < 0 && (wiki ? /^## (출처|History)$/.test(text) : text === '### 🏷️ 관련 태그')) before = i;
    } else if (inSection && /^- \[\[/.test(text)) {
      lastLink = i;
    }
  }
  if (frontmatter || fence) throw new NoteError('닫히지 않은 메타데이터나 코드 블록을 먼저 확인하세요.');
  if (section >= 0) {
    const at = (lastLink >= 0 ? lastLink : section) + 1;
    const prefix = lines.slice(0, at).join('');
    const suffix = lines.slice(at).join('');
    const gap = (prefix.endsWith('\n') ? '' : eol) + (lastLink < 0 ? eol : '');
    return prefix + gap + line + (prefix.endsWith('\n') ? eol : '') + suffix;
  }
  const heading = wiki ? '## 관련 문서' : CONNECTED;
  if (before < 0) before = trailingRule;
  const prefix = before < 0 ? content : lines.slice(0, before).join('');
  const suffix = before < 0 ? '' : lines.slice(before).join('');
  const gap = !prefix || /\n\r?\n$/.test(prefix) ? '' : prefix.endsWith('\n') ? eol : eol + eol;
  return prefix + gap + heading + eol + eol + line + eol + (suffix ? eol + suffix : '');
}
