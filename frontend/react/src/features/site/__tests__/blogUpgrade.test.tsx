/**
 * ADR 0391 (a) / UX_UPGRADE-site — the blog index + post upgrades (G1/G3/G4/G6).
 *
 * These pin BEHAVIOUR, not markup: the filter actually narrows the rendered
 * list, "show more" actually reveals the next batch, the pager points at the
 * chronologically adjacent posts, and the related rail is honest — it only
 * calls posts "related" when they truly share a facet, and never lists the
 * post you're already reading.
 *
 * Sabotages that red it (/grade-tests w50): an unfiltered list, no slice to
 * the first batch, a "show more" that never goes away, a lower filter-band
 * threshold, no reading estimate, older/newer swapped (labels OR indexes), the
 * current post in its own rail, a related cap below the real matches, a
 * zero-score post called "related", a pager on a one-post blog, a copy of the
 * wrong URL, a copy button with no clipboard.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { BlogPost } from '../blogClient.js';
import type { PublicPage, PublicPageResult } from '../siteClient.js';

const fetchBlog = vi.fn<() => Promise<BlogPost[] | null>>();
const pageResult = vi.fn<() => Promise<PublicPageResult>>();

// ADR 1276 — the page view is not under test here (visitorSignal.test.tsx owns it).
vi.mock('../visitorSignal.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), trackPageview: () => () => {} }));
vi.mock('../blogClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchBlog: () => fetchBlog(),
  blogFeedUrl: () => 'https://example.test/feed.xml',
}));
vi.mock('../siteClient.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The page consumers read the discriminated result (R2-G2).
  fetchPublicPageResult: () => pageResult(),
}));

// BEH-01 (ADR 1288) — which page key the page measures under, read through the hook.
const heatCalls = vi.fn<(orgId: unknown, page: unknown, experimentId?: unknown) => void>();
vi.mock('../usePublicHeat.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePublicHeat: (orgId: unknown, page: unknown, experimentId?: unknown) => heatCalls(orgId, page, experimentId),
}));
const lastHeat = (): unknown[] | undefined => heatCalls.mock.calls.at(-1);

const { BlogPage } = await import('../BlogPage.js');
const { BlogPostPage } = await import('../BlogPostPage.js');

afterEach(() => { cleanup(); vi.resetAllMocks(); });

/** N posts, newest-first, alternating category so relatedness is testable. */
function posts(n: number): BlogPost[] {
  return Array.from({ length: n }, (_, i) => ({
    pageId: `page:${i}`,
    slug: `post-${i}`,
    title: `Post ${i}`,
    excerpt: i === 0 ? 'A unicorn appears' : `Body of post ${i}`,
    category: i % 2 === 0 ? 'engineering' : 'product',
    tags: [],
    publishedAt: `2026-07-${String(20 - i).padStart(2, '0')}T00:00:00.000Z`,
    readingMinutes: i + 1,
  }));
}

describe('blog index — filter (G1) + show more (G3)', () => {
  it('turns an empty index into useful next steps, not a dead end', async () => {
    fetchBlog.mockResolvedValue([]);
    render(<MemoryRouter><BlogPage orgId="org-1" route={{ kind: 'index' }} /></MemoryRouter>);
    await screen.findByRole('heading', { level: 2, name: /no articles have been published/i });
    expect(screen.getByRole('link', { name: /read the quickstart/i }).getAttribute('href')).toBe('/docs/quickstart');
    expect(screen.getByRole('link', { name: /explore features/i }).getAttribute('href')).toBe('/p/features');
  });

  it('filters the rendered list by title/excerpt and offers a way back', async () => {
    fetchBlog.mockResolvedValue(posts(6));
    render(<MemoryRouter><BlogPage orgId="org-1" route={{ kind: 'index' }} /></MemoryRouter>);
    await screen.findByText('Post 0');
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(6);

    fireEvent.change(screen.getByRole('textbox', { name: /filter posts/i }), { target: { value: 'unicorn' } });
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1));
    expect(screen.getByText('Post 0')).toBeTruthy();

    // A query that matches nothing lands on the designed empty state, not a blank list.
    fireEvent.change(screen.getByRole('textbox', { name: /filter posts/i }), { target: { value: 'zzzz' } });
    await screen.findByText(/No posts match/);
    fireEvent.click(screen.getByRole('button', { name: /show all posts/i }));
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(6));
  });

  it('shows the first batch only, then reveals the next on "show more"', async () => {
    fetchBlog.mockResolvedValue(posts(14));
    render(<MemoryRouter><BlogPage orgId="org-1" route={{ kind: 'index' }} /></MemoryRouter>);
    await screen.findByText('Post 0');
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(10);
    expect(screen.queryByText('Post 10')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /show 4 more/i }));
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(14));
    // Exhausted ⇒ the control disappears rather than sitting there inert.
    expect(screen.queryByRole('button', { name: /show .* more/i })).toBeNull();
  });

  it('hides the filter band for a short list (it would be noise)', async () => {
    fetchBlog.mockResolvedValue(posts(3));
    render(<MemoryRouter><BlogPage orgId="org-1" route={{ kind: 'index' }} /></MemoryRouter>);
    await screen.findByText('Post 0');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('renders the server reading estimate on a card (G2)', async () => {
    fetchBlog.mockResolvedValue(posts(3));
    render(<MemoryRouter><BlogPage orgId="org-1" route={{ kind: 'index' }} /></MemoryRouter>);
    expect(await screen.findByText('1 min read')).toBeTruthy();
  });
});

describe('blog post — pager + related rail (G4)', () => {
  const page: PublicPage = { slug: 'post-2', title: 'Post 2', sections: [], updatedAt: '2026-07-18T00:00:00.000Z', seo: { title: 'Post 2', description: '', canonicalUrl: '', ogTitle: 'Post 2', ogDescription: '', noindex: false } };

  it('links the chronologically adjacent posts and never the current one', async () => {
    pageResult.mockResolvedValue({ status: 'ok', page });
    fetchBlog.mockResolvedValue(posts(6));
    render(<MemoryRouter><BlogPostPage orgId="org-1" slug="post-2" /></MemoryRouter>);
    await screen.findByRole('heading', { level: 1, name: 'Post 2' });

    const pager = screen.getByRole('navigation', { name: /nearby posts/i });
    // The list is newest-first: index 1 is NEWER than 2, index 3 is OLDER —
    // each under its own direction label (a swap must not pass).
    expect(within(pager).getByRole('link', { name: /older post\s*post 3/i }).getAttribute('href')).toBe('/blog/post-3');
    expect(within(pager).getByRole('link', { name: /newer post\s*post 1/i }).getAttribute('href')).toBe('/blog/post-1');

    // The rail lists exactly the OTHER posts sharing post-2's category
    // (engineering: posts 0 and 4) — never post-2 itself, never a product post.
    const related = screen.getByRole('heading', { name: /related reading/i }).closest('section');
    if (!related) throw new Error('the related rail is not a section');
    expect(within(related).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/blog/post-0', '/blog/post-4']);
  });

  it('falls back to a NEUTRAL heading when nothing shares a facet', async () => {
    pageResult.mockResolvedValue({ status: 'ok', page });
    // Every post in its own category, no tags ⇒ zero relatedness.
    fetchBlog.mockResolvedValue(posts(4).map((p, i) => ({ ...p, category: `cat-${i}` })));
    render(<MemoryRouter><BlogPostPage orgId="org-1" slug="post-2" /></MemoryRouter>);
    await screen.findByRole('heading', { level: 1, name: 'Post 2' });
    expect(screen.queryByRole('heading', { name: /related reading/i })).toBeNull();
    expect(screen.getByRole('heading', { name: /more posts/i })).toBeTruthy();
  });

  it('a single-post blog shows neither pager nor rail', async () => {
    pageResult.mockResolvedValue({ status: 'ok', page: { ...page, slug: 'post-0', title: 'Post 0' } });
    fetchBlog.mockResolvedValue(posts(1));
    render(<MemoryRouter><BlogPostPage orgId="org-1" slug="post-0" /></MemoryRouter>);
    await screen.findByRole('heading', { level: 1, name: 'Post 0' });
    expect(screen.queryByRole('navigation', { name: /nearby posts/i })).toBeNull();
    expect(screen.queryByRole('heading', { name: /related reading|more posts/i })).toBeNull();
  });
});

describe('blog post — copy link (G6)', () => {
  it('copies the URL and confirms, and is ABSENT when the browser has no clipboard', async () => {
    pageResult.mockResolvedValue({ status: 'ok', page: { slug: 'post-0', title: 'Post 0', sections: [], updatedAt: '', seo: { title: '', description: '', canonicalUrl: '', ogTitle: '', ogDescription: '', noindex: false } } });
    fetchBlog.mockResolvedValue(posts(2));

    const writeText = vi.fn<(s: string) => Promise<void>>().mockResolvedValue();
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    try {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      render(<MemoryRouter><BlogPostPage orgId="org-1" slug="post-0" /></MemoryRouter>);
      const btn = await screen.findByRole('button', { name: /copy link/i });
      fireEvent.click(btn);
      await waitFor(() => expect(screen.getByText('Copied')).toBeTruthy());
      expect(writeText).toHaveBeenCalledWith(window.location.href);

      cleanup();
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      render(<MemoryRouter><BlogPostPage orgId="org-1" slug="post-0" /></MemoryRouter>);
      await screen.findByRole('heading', { level: 1, name: 'Post 0' });
      expect(screen.queryByRole('button', { name: /copy link/i })).toBeNull();
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});

describe('BEH-01 — the blog measures its clicks', () => {
  it('the index under `/blog` once its list loads; a post under its own slug once it loads', async () => {
    fetchBlog.mockResolvedValue(posts(2));
    render(<MemoryRouter><BlogPage orgId="org-1" route={{ kind: 'index' }} /></MemoryRouter>);
    expect(lastHeat()).toEqual(['org-1', null, undefined]);
    await screen.findByText('Post 0');
    expect(lastHeat()).toEqual(['org-1', '/blog', undefined]);
    cleanup();
    pageResult.mockResolvedValue({ status: 'ok', page: { slug: 'post-1', title: 'Post 1', sections: [], updatedAt: '2026-07-18T00:00:00.000Z', seo: { title: 'Post 1', description: '', canonicalUrl: '', ogTitle: 'Post 1', ogDescription: '', ogImage: '', noindex: false } } as unknown as PublicPage });
    fetchBlog.mockResolvedValue(posts(2));
    render(<MemoryRouter><BlogPostPage orgId="org-1" slug="post-1" /></MemoryRouter>);
    await screen.findByRole('heading', { level: 1, name: 'Post 1' });
    expect(lastHeat()).toEqual(['org-1', 'post-1', undefined]);
  });
});

