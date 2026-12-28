import type { SyntaxNode } from '@lezer/common';
import { parser, Table } from '@lezer/markdown';
import { NoteError } from '../../adapters/obsidian/note-pair.js';

export class DuplicateLink extends NoteError {}

export interface Insertion {
  offset: number;
  text: string;
}

// Extend the Markdown tokenizer so escapes, code spans, fences and tables
// determine whether Obsidian syntax is active, including within quotes/lists.
const markdown = parser.configure([Table, {
  defineNodes: ['WikiLink', 'CommentMark'],
  parseInline: [{
    name: 'Obsidian',
    before: 'Link',
    parse(cx, next, pos) {
      if (next === 37 && cx.char(pos + 1) === 37) {
        return cx.addElement(cx.elt('CommentMark', pos, pos + 2));
      }
      if (next !== 91 && next !== 33) return -1;
      const start = next === 33 ? pos + 1 : pos;
      if (cx.slice(start, start + 2) !== '[[') return -1;
      const match = /^\[\[[^\[\]\n]+\]\]/.exec(cx.slice(start, cx.end));
      return match ? cx.addElement(cx.elt('WikiLink', pos, start + match[0].length)) : -1;
    },
  }],
}]);

function wikiPath(link: string): string {
  return link.slice(link.indexOf('[[') + 2, -2).split(/#|\\?\|/, 1)[0].trim();
}

// Obsidian also accepts unquoted spaces, outside CommonMark's URL grammar.
function spacedDestination(text: string, start: number): string | undefined {
  if (text[start] !== '(') return;
  let depth = 1;
  for (let i = start + 1; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(start + 1, i).trim();
  }
}

function markdownPath(text: string, link: SyntaxNode): string | undefined {
  const url = link.getChild('URL');
  const raw = url ? text.slice(url.from, url.to) : spacedDestination(text, link.to);
  if (!raw) return;
  const path = raw.replace(/^<|>$/g, '').split('#', 1)[0].replace(/\\([()])/g, '$1');
  try {
    return decodeURIComponent(path.replace(/%(?![0-9a-f]{2})/gi, '%25'));
  } catch {
    return path;
  }
}

export function parseUnlinked(text: string, isTarget: (path: string) => boolean): SyntaxNode {
  const check = (path?: string) => {
    if (path && isTarget(path)) throw new DuplicateLink('이미 연결된 노트입니다.');
  };
  // A rule alone is not metadata. Keep empty or comment-only headers intact.
  const header = /^\uFEFF?---[ \t]*\n((?:.*\n)*?)---[ \t]*(?:\n|$)/.exec(text);
  const firstKey = header?.[1].split('\n').find(row => row.trim() && !row.startsWith('#'));
  if (header && (!firstKey || /^[^\s#][^:]*:(?:\s|$)/.test(firstKey))) {
    markdown.parse(header[1]).iterate({ enter(node) {
      if (node.name === 'WikiLink') check(wikiPath(header[1].slice(node.from, node.to)));
    } });
    text = header[0].replace(/[^\n]/g, ' ') + text.slice(header[0].length);
  }
  let tree = markdown.parse(text);
  if (text.includes('%%')) {
    let start = -1;
    tree.iterate({ enter(node) {
      if (node.name !== 'CommentMark') return;
      if (start < 0) start = node.from;
      else {
        text = text.slice(0, start) + text.slice(start, node.to).replace(/[^\n]/g, ' ') + text.slice(node.to);
        start = -1;
      }
    } });
    if (start >= 0) throw new NoteError('닫히지 않은 주석을 확인하세요.');
    tree = markdown.parse(text);
  }
  tree.iterate({ enter(node) {
    if (node.name === 'FencedCode' && node.node.getChildren('CodeMark').length !== 2) {
      throw new NoteError('닫히지 않은 코드 블록을 확인하세요.');
    }
    if (node.name === 'WikiLink') check(wikiPath(text.slice(node.from, node.to)));
    if (node.name === 'Link' || node.name === 'Image') check(markdownPath(text, node.node));
  } });
  return tree.topNode;
}

const CONNECTED = '### 🔗 연결된 노트';

// Plan a single insertion from exactly the text being edited. Never use cached
// positions: even the preceding connection may not have been indexed yet.
export function planConnection(content: string, line: string, wiki: boolean,
  isTarget: (path: string) => boolean): Insertion {
  const text = content.replace(/\r\n/g, '\n');
  const root = parseUnlinked(text, isTarget);
  const boundaries: SyntaxNode[] = [];
  for (let node = root.firstChild; node; node = node.nextSibling) {
    if (node.name.startsWith('ATXHeading') || node.name.startsWith('SetextHeading') ||
        node.name === 'HorizontalRule') boundaries.push(node);
  }
  const title = (node: SyntaxNode) => text.slice(node.from, node.to).trimEnd();
  const section = wiki
    ? boundaries.find(h => /^##\s+관련\s+(개념|문서|항목|페이지|주제)$/.test(title(h))) ??
      boundaries.find(h => /^##\s+관련\s+/.test(title(h)))
    : boundaries.find(h => title(h) === CONNECTED);
  const next = section ? boundaries[boundaries.indexOf(section) + 1]
    : boundaries.find(h => wiki ? /^## (출처|History)$/.test(title(h)) : title(h) === '### 🏷️ 관련 태그');
  const rule = root.lastChild?.name === 'HorizontalRule' ? root.lastChild : null;
  const boundary = next ?? rule;
  const last = boundary ? boundary.prevSibling : root.lastChild;
  const afterList = section && last?.name === 'BulletList';
  // Insert at a line boundary after the entire block, before any separator
  // whitespace. Translate that one offset back to the original mixed EOL text.
  const limit = boundary ? text.lastIndexOf('\n', boundary.from - 1) + 1 : text.length;
  const bodyEnd = text.slice(0, limit).trimEnd().length;
  const end = text.indexOf('\n', bodyEnd);
  let offset = !bodyEnd ? 0 : end < 0 ? text.length : end + 1;
  if (content !== text) {
    const lines = text.slice(0, offset).split('\n').length - 1;
    offset = offset === text.length ? content.length : content.split('\n', lines).join('\n').length + (lines ? 1 : 0);
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const before = offset ? (content[offset - 1] === '\n' ? '' : eol) + (afterList ? '' : eol) : '';
  const heading = section ? '' : (wiki ? '## 관련 문서' : CONNECTED) + eol + eol;
  const suffix = content.slice(offset);
  const after = suffix ? (suffix.startsWith(eol) ? eol : eol + eol)
    : section && !content.endsWith('\n') ? '' : eol;
  return { offset, text: before + heading + line + after };
}
