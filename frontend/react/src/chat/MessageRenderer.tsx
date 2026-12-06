/**
 * MessageRenderer — splits message content into text + code-block +
 * audio segments and renders each appropriately.
 *
 * Fence parser is intentionally simple: regex on triple-backtick fences
 * with an optional language hint, matching the MyndHyve ChatPanel
 * pattern. Syntax highlighting skipped deliberately (regex-based
 * highlighters are brittle on partial streamed content).
 *
 * The text segments between code fences render through `react-markdown`
 * + `remark-gfm` when the `markdown` prop is true (assistant turns).
 * User turns render as plain whitespace-pre-wrap so the user's
 * literal text doesn't get reformatted (typing `**foo**` in a question
 * shouldn't render bold). Partial / streaming markdown renders as
 * plain text until the closing delimiter arrives — incomplete `**bold`
 * stays visible verbatim rather than disappearing.
 *
 * Multi-modal content (audio for now; image + file are trivial
 * extensions when needed) renders as inline players / thumbnails.
 */

import { lazy, Suspense, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
// ADR 0129 — KaTeX math. `remark-math` + `rehype-katex` + `katex` are pinned into
// the lazy `markdown` chunk by vite manualChunks, so they stay OFF the entry bundle.
import remarkMath from 'remark-math';
import { escapeCurrencyDollars } from './currencyDollars.js';
import rehypeKatex from 'rehype-katex';
import { CodeBlock } from './CodeBlock.js';
const MermaidDiagram = lazy(() => import('./MermaidDiagram.js').then((m) => ({ default: m.MermaidDiagram })));
import 'katex/dist/katex.min.css';
import type { ContentPart } from './hooks/useChatSession.js';
import { mediaSrc } from './mediaSrc.js';
import { chatUrlTransform, parseFeatureLink } from './lib/chatLinkResolvers.js';
import { ChatFeatureLink } from './ChatFeatureLink.js';
import { formatDurationSeconds } from '../i18n/format.js';
import { MicIcon } from '../ui/icons/MicIcon.js';
import { PaperclipIcon } from '../ui/icons/index.js';

/** Overrides applied to ReactMarkdown's element renderers. Two
 *  behaviors we want different from the defaults:
 *
 *  - `a` — always open assistant-output links in a new tab with
 *    `rel="noopener noreferrer"`. The chat surface is the long-lived
 *    workspace; clicking a link should NOT navigate it away from the
 *    in-flight conversation. URL sanitization (defaultUrlTransform)
 *    already strips `javascript:` + other unsafe protocols upstream.
 *
 *  - `input` — GFM task-list checkboxes (`- [ ]` / `- [x]`) render
 *    interactive by default but have no handler wired, so clicks
 *    toggle visually then snap back on re-render. Force `disabled`
 *    so the checkbox reads as read-only state. */
const CHAT_MD_COMPONENTS: Components = {
  a: ({ href, children, ...rest }) => {
    // ADR 1040 D7 F4 — a registered feature scheme is resolved per viewer to an
    // in-app route (or stays text); it is never used as an href as written.
    const feature = parseFeatureLink(href);
    if (feature) return <ChatFeatureLink id={feature.id} resolve={feature.resolve}>{children}</ChatFeatureLink>;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
        {children}
      </a>
    );
  },
  input: (props) => (
    props.type === 'checkbox'
      ? <input {...props} disabled className="u-cursor-default" />
      : <input {...props} />
  ),
};

interface TextSegment { kind: 'text'; content: string }
interface CodeSegment { kind: 'code'; content: string; language?: string | undefined }
type Segment = TextSegment | CodeSegment;

const FENCE_RE = /```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g;

export function parseSegments(content: string): readonly Segment[] {
  const segments: Segment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  FENCE_RE.lastIndex = 0;
  while ((match = FENCE_RE.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: 'text', content: content.slice(lastIndex, match.index) });
    }
    segments.push({
      kind: 'code',
      content: match[2] ?? '',
      language: match[1] && match[1].length > 0 ? match[1] : undefined,
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < content.length) {
    segments.push({ kind: 'text', content: content.slice(lastIndex) });
  }
  return segments;
}

/** RFC 0055 §B rendering hint (carried on the assistant turn's meta). */
interface RenderingHint {
  display: 'markdown' | 'code' | 'card' | 'image' | 'audio' | 'file';
  mimeType?: string;
  lang?: string;
  alt?: string;
  title?: string;
}

interface RendererProps {
  content: string | readonly ContentPart[];
  /** Render text segments through `react-markdown` + `remark-gfm`.
   *  Default `false` keeps user turns rendering as literal text so a
   *  user's `**hello**` doesn't suddenly render bold. Assistant turns
   *  pass `true` from MessageBubble. */
  markdown?: boolean;
  /** RFC 0055 §B hint for how to render string content. Advisory — an
   *  unrecognized `display` falls back to the default text rendering.
   *  Only consulted for string content; `image`/`audio`/`file` payloads
   *  arrive as `ContentPart[]` and render via their own branches. */
  rendering?: RenderingHint | undefined;
}

export function MessageRenderer({ content, markdown = false, rendering }: RendererProps): JSX.Element {
  if (typeof content === 'string') {
    // RFC 0055 §B: honor the producer's rendering hint for string content.
    // Unrecognized / media families degrade gracefully to default text.
    switch (rendering?.display) {
      case 'code':
        return <CodeBlock source={content} language={rendering.lang} />;
      case 'card':
        return <RenderingCard title={rendering.title}>{content}</RenderingCard>;
      case 'markdown':
        return <TextWithCodeBlocks content={content} markdown />;
      default:
        return <TextWithCodeBlocks content={content} markdown={markdown} />;
    }
  }
  // ContentPart[] — multi-modal user (or future assistant) message.
  return (
    <>
      {content.map((part, i) => {
        if (part.type === 'text') return <TextWithCodeBlocks key={i} content={part.text} markdown={markdown} />;
        if (part.type === 'audio') {
          return (
            <AudioAttachment
              key={i}
              mimeType={part.mimeType}
              dataBase64={part.dataBase64}
              durationSeconds={part.durationSeconds}
            />
          );
        }
        if (part.type === 'image') {
          return <ImageAttachment key={i} mimeType={part.mimeType} url={part.url} dataBase64={part.dataBase64} alt={part.alt} />;
        }
        if (part.type === 'file') {
          return <FileAttachment key={i} mimeType={part.mimeType} url={part.url} dataBase64={part.dataBase64} name={part.name} />;
        }
        return null;
      })}
    </>
  );
}

function TextWithCodeBlocks({ content, markdown }: { content: string; markdown: boolean }): JSX.Element {
  const segments = parseSegments(content);
  return (
    <>
      {segments.map((seg, i) =>
        seg.kind === 'text' ? (
          markdown
            ? <MarkdownText key={i} content={seg.content} />
            : <span key={i} className="msgrender-pre-text">{seg.content}</span>
        ) : (
          seg.language === 'mermaid'
            ? <Suspense key={i} fallback={<CodeBlock source={seg.content} language="mermaid" />}><MermaidDiagram source={seg.content} /></Suspense>
            : <CodeBlock key={i} source={seg.content} language={seg.language} />
        ),
      )}
    </>
  );
}

/** Render a plain-text segment as GFM markdown using openwop's theme
 *  tokens. Headings / lists / emphasis / links / tables / blockquotes /
 *  inline-code all wired to `var(--ink)` / `var(--clay-text)` /
 *  `var(--rule)` / `var(--mono)` so dark-mode + reduced-motion
 *  pick up the same overrides as the rest of the chat. Block-level
 *  triple-backtick fences never reach this component (handled by the
 *  fence parser above as `CodeBlock`); inline-code (`single backticks`)
 *  is the only code surface here. */
function MarkdownText({ content }: { content: string }): JSX.Element {
  return (
    <div className="chat-md msgrender-md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        // ADR 0129: `trust:false` (no \href/\url command injection) + `throwOnError:false`
        // (a malformed/partial expression degrades to the literal source, never throws).
        // ADR 0129 Phase 4 (a11y) — `output: 'htmlAndMathml'` is KaTeX's default, but
        // we set it EXPLICITLY: the MathML sibling is what screen readers announce, so
        // this is an accessibility-critical setting that must not silently change if a
        // future KaTeX default does.
        rehypePlugins={[[rehypeKatex, { trust: false, throwOnError: false, output: 'htmlAndMathml' }]]}
        components={CHAT_MD_COMPONENTS}
        // ADR 1040 D7 F4 — the default sanitizer, except that a REGISTERED
        // feature scheme survives to be resolved (an unregistered one is blanked).
        urlTransform={chatUrlTransform}
      >
        {escapeCurrencyDollars(content)}
      </ReactMarkdown>
    </div>
  );
}

/** RFC 0055 §B `display: card` — a titled container around the (markdown)
 *  body, for structured/summary payloads the producer wants set apart. */
function RenderingCard({ title, children }: { title?: string | undefined; children: string }): JSX.Element {
  return (
    <div className="msgrender-card">
      {title && (
        <div className="u-pad-6x10 u-border-b u-fs-12 u-fw-600 u-ink">
          {title}
        </div>
      )}
      <div className="u-p-2-5">
        <MarkdownText content={children} />
      </div>
    </div>
  );
}

interface AudioProps {
  mimeType: string;
  dataBase64: string;
  durationSeconds?: number | undefined;
}

function AudioAttachment({ mimeType, dataBase64, durationSeconds }: AudioProps): JSX.Element {
  const { t } = useTranslation('chat');
  const url = useMemo(() => `data:${mimeType};base64,${dataBase64}`, [mimeType, dataBase64]);
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => () => {
    audioRef.current?.pause();
  }, []);

  return (
    <div className="u-flex u-items-center u-gap-2 u-my-1-5 u-pad-6x10 u-bg-bg u-border u-radius u-fs-12">
      <MicIcon size={14} />
      <span className="u-shrink-0">
        {durationSeconds != null
          ? t('voiceWithDuration', { duration: formatDurationSeconds(durationSeconds) })
          : t('voiceLabel')}
      </span>
      <audio
        ref={audioRef}
        controls
        preload="metadata"
        src={url}
        className="msgrender-audio"
      />
    </div>
  );
}

/** RFC 0055 media.image — inline image with `alt` wired for screen readers. */
function ImageAttachment({ mimeType, url, dataBase64, alt }: { mimeType: string; url?: string | undefined; dataBase64?: string | undefined; alt?: string | undefined }): JSX.Element | null {
  const src = useMemo(() => mediaSrc(mimeType, url, dataBase64), [mimeType, url, dataBase64]);
  if (!src) return null;
  return (
    <figure className="u-my-1-5">
      <img
        src={src}
        alt={alt ?? ''}
        loading="lazy"
        className="msgrender-img"
      />
      {/* aria-hidden: the same text is the img's accessible name (alt); the
          visible caption would otherwise double-announce to screen readers. */}
      {alt && <figcaption aria-hidden="true" className="msgrender-figcaption">{alt}</figcaption>}
    </figure>
  );
}

/** RFC 0055 media.file — download chip for non-renderable assets. */
function FileAttachment({ mimeType, url, dataBase64, name }: { mimeType: string; url?: string | undefined; dataBase64?: string | undefined; name?: string | undefined }): JSX.Element | null {
  const href = useMemo(() => mediaSrc(mimeType, url, dataBase64), [mimeType, url, dataBase64]);
  if (!href) return null;
  return (
    <a
      href={href}
      download={name ?? ''}
      target="_blank"
      rel="noreferrer"
      className="msgrender-file"
    >
      <PaperclipIcon size={14} />
      <span>{name ?? mimeType}</span>
    </a>
  );
}
