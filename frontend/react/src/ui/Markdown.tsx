/**
 * Markdown — shared read-only Markdown renderer for agent prose surfaces
 * (persona descriptions, responsibilities, instructions, system prompts,
 * task details). GFM via `remark-gfm`; themed through the `chat-md` prose
 * class in global.css (the same class the chat bubbles use — one source of
 * truth for markdown typography).
 *
 * Security: react-markdown does NOT render raw HTML unless `rehype-raw` is
 * added (it is not), and its `defaultUrlTransform` strips `javascript:` and
 * other unsafe link protocols. So user/agent-authored markdown renders
 * XSS-safe without a separate sanitizer. Links open in a new tab so clicking
 * one from a long-lived workspace doesn't navigate it away; GFM task-list
 * checkboxes render disabled (read-only state, no toggle handler).
 */

import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { TableScroll } from './DataTable.js';

type HastNode = { type?: string; tagName?: string; value?: string; children?: HastNode[] };
const textOf = (n: HastNode): string => (n.type === 'text' ? n.value ?? '' : (n.children ?? []).map(textOf).join(''));
/** A markdown table's column headings, joined, as its scroll region's name; undefined when it has none. */
function headingsOf(table: HastNode | undefined): string | undefined {
  const cells: string[] = [];
  const walk = (n: HastNode): void => { if (n.tagName === 'th') cells.push(textOf(n).trim()); else (n.children ?? []).forEach(walk); };
  if (table) walk(table);
  const label = cells.filter(Boolean).join(', ');
  return label || undefined;
}

const MD_COMPONENTS: Components = {
  a: ({ href, children, ...rest }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
      {children}
    </a>
  ),
  // A wide table scrolls inside its own region instead of widening whatever holds it (an inbox card on a phone was
  // 591 px on a 390 px screen). TableScroll is focusable and named only while it actually scrolls.
  // It is named by its column headings, the only words a markdown table carries for itself.
  table: ({ node, ...props }) => (
    <TableScroll label={headingsOf(node)}>
      <table {...props} />
    </TableScroll>
  ),
  input: (props) =>
    props.type === 'checkbox' ? (
      <input {...props} disabled className="mdview-checkbox" />
    ) : (
      <input {...props} />
    ),
};

export function Markdown({
  children,
  className,
  style,
}: {
  children: string;
  className?: string;
  style?: React.CSSProperties;
}): JSX.Element {
  return (
    <div className={`${className ? `chat-md ${className}` : 'chat-md'} mdview-root`} style={style}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
