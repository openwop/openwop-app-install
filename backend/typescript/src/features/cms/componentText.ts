/**
 * ADR 1365 — a component section as markdown: what "copy page as markdown", a shared link
 * and the search index read. The same parts, in the order the page shows them.
 */
import { isFragmentHref, isInternalHref } from '../../host/internalHref.js';
import { componentItems, type ComponentPart } from './componentDesign.js';

const linkable = (url: string): boolean => /^(https?:|mailto:)/i.test(url) || isInternalHref(url) || isFragmentHref(url);

/** Without `assetUrl` a picture gives its description. */
export function componentMarkdown(data: Readonly<Record<string, unknown>>, assetUrl?: (token: string) => string): string {
  const lines = (p: ComponentPart): string[] => {
    switch (p.part) {
      case 'heading': return [`### ${p.text ?? ''}`];
      case 'text': return [p.text ?? ''];
      case 'list': return [(p.lines ?? []).map((l) => `- ${l}`).join('\n')];
      case 'image': return [assetUrl ? `![${p.alt ?? ''}](${assetUrl(p.imageToken ?? '')})` : `*${p.alt ?? ''}*`];
      case 'button': return [linkable(p.href ?? '') ? `[${p.text ?? ''}](${p.href ?? ''})` : p.text ?? ''];
      case 'stack': case 'grid': case 'box': return (p.children ?? []).flatMap(lines);
    }
  };
  return componentItems(data).flatMap((i) => lines(i.part)).join('\n\n');
}
