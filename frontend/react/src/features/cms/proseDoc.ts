/**
 * ADR 1364 D3 — the CMS prose text (`proseBlocks.ts`) as an editor document, and back.
 * What is stored stays the same text. The editor only opens text it can put back
 * exactly as visitors see it (`proseRoundTrips`); the rest is edited as written.
 */
import type { JSONContent } from '@tiptap/core';
import { parseProseBlocks } from './proseBlocks.js';

/** The inline marks of `inlineMarkdown` (`SectionRenderer.tsx`), which do not nest. */
const INLINE = /\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|==([^=\n]+)==/g;
const WRAP: Readonly<Record<string, string>> = { bold: '**', italic: '*', code: '`', highlight: '==' };

function inlineToNodes(text: string): JSONContent[] {
  const out: JSONContent[] = [];
  const push = (t: string | undefined, type?: string, attrs?: Record<string, unknown>): void => {
    if (t) out.push({ type: 'text', text: t, ...(type ? { marks: [{ type, ...(attrs ? { attrs } : {}) }] } : {}) });
  };
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    push(text.slice(last, m.index));
    if (m[1]) push(m[1], 'bold');
    else if (m[2]) push(m[2], 'italic');
    else if (m[3]) push(m[3], 'code');
    else if (m[4]) push(m[4], 'link', { href: m[5] });
    else push(m[6], 'highlight');
    last = m.index + m[0].length;
  }
  push(text.slice(last));
  return out;
}

function nodesToInline(nodes: readonly JSONContent[] | undefined): string {
  return (nodes ?? []).map((n) => {
    const text = n.text ?? '';
    const mark = n.marks?.[0];
    if (!mark) return text;
    // Marks sit on the words: `**bold **` would show its asterisks.
    const [, lead = '', body = '', tail = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text) ?? [];
    if (!body) return text;
    if (mark.type === 'link') return `${lead}[${body}](${String(mark.attrs?.href ?? '').replace(/\s/g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29')})${tail}`;
    const w = WRAP[mark.type] ?? '';
    return `${lead}${w}${body}${w}${tail}`;
  }).join('');
}

const paragraph = (text: string): JSONContent => ({ type: 'paragraph', content: inlineToNodes(text) });

export function proseToDoc(text: string): JSONContent {
  const content = parseProseBlocks(text).map((b): JSONContent => {
    switch (b.kind) {
      case 'h3': return { type: 'heading', attrs: { level: 3 }, content: inlineToNodes(b.text) };
      case 'ul': case 'ol': return { type: b.kind === 'ul' ? 'bulletList' : 'orderedList', content: b.items.map((it) => ({ type: 'listItem', content: [paragraph(it)] })) };
      case 'quote': return { type: 'blockquote', content: [paragraph(b.text)] };
      default: return paragraph(b.text);
    }
  });
  return { type: 'doc', content: content.length > 0 ? content : [{ type: 'paragraph' }] };
}

export function docToProse(doc: JSONContent): string {
  const line = (n: JSONContent): string => nodesToInline(n.content).trim();
  const lines = (n: JSONContent): string[] => (n.content ?? []).flatMap((c) => (c.type === 'paragraph' ? [line(c)] : lines(c))).filter(Boolean);
  return (doc.content ?? []).map((n) => {
    switch (n.type) {
      case 'heading': return line(n) ? `### ${line(n)}` : '';
      case 'bulletList': return lines(n).map((l) => `- ${l}`).join('\n');
      case 'orderedList': return lines(n).map((l, i) => `${i + 1}. ${l}`).join('\n');
      case 'blockquote': return lines(n).map((l) => `> ${l}`).join('\n');
      default: return line(n);
    }
  }).filter(Boolean).join('\n\n');
}

/** Whether editing `text` as a document would leave what it says and shows alone. */
export function proseRoundTrips(text: string): boolean {
  return JSON.stringify(parseProseBlocks(docToProse(proseToDoc(text)))) === JSON.stringify(parseProseBlocks(text));
}
