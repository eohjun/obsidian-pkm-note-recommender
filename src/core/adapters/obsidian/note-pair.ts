import { TFile, type Vault } from 'obsidian';

// Keep both identity and path. Obsidian mutates the same TFile on rename.
export interface NoteRef {
  file: TFile;
  path: string;
}

export interface NotePair {
  source: NoteRef;
  target: NoteRef;
}

export class NoteError extends Error {
  constructor(message: string, readonly panelMessage = message) {
    super(message);
  }
}

export function isWiki(vault: Vault, path: string): boolean {
  return ['investment', 'basement'].includes(vault.getName()) && path.startsWith('01_Wiki/');
}

export function resolveNote(vault: Vault, folder: string, path: string): NoteRef {
  if (!path || /[\\:\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new NoteError('볼트 안의 상대 경로를 지정하세요.', 'Use a vault-relative path.');
  }
  if (!path.endsWith('.md')) throw new NoteError('마크다운(.md) 노트만 연결할 수 있습니다.', 'Only Markdown (.md) notes are supported.');
  const root = folder.replace(/\/+$/, '');
  if (!root || !path.startsWith(root + '/')) throw new NoteError('설정한 노트 폴더 밖의 경로입니다.', 'Outside the configured notes folder.');
  if (isWiki(vault, path) && /^01_Wiki\/(index|log)\.md$/i.test(path)) {
    throw new NoteError('위키 색인과 작업 기록은 연결 대상에서 제외됩니다.', 'Wiki index and log notes are excluded.');
  }
  const file = vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile) || file.extension !== 'md' || file.path !== path) {
    throw new NoteError('지정한 노트를 찾을 수 없습니다. 경로를 확인하세요.', 'Note not found. Check the path.');
  }
  return { file, path };
}

export function resolvePair(vault: Vault, folder: string, source: string, target: string): NotePair {
  const pair = { source: resolveNote(vault, folder, source), target: resolveNote(vault, folder, target) };
  if (pair.source.file === pair.target.file) throw new NoteError('같은 노트끼리는 연결할 수 없습니다.', 'Choose two different notes.');
  return pair;
}

export function checkPair(vault: Vault, folder: string, pair: NotePair): void {
  const current = resolvePair(vault, folder, pair.source.path, pair.target.path);
  if (current.source.file !== pair.source.file || current.target.file !== pair.target.file) {
    throw new NoteError('노트가 교체되었습니다. 후보를 다시 선택하세요.', 'Note replaced. Select the pair again.');
  }
}
