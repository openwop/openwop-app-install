/**
 * ADR 1377 item 20 — how `cms` gets a page as a visitor would read it. Drawing a page
 * belongs to `publishing`, which imports `cms`; `cms` must not import it back, so
 * `publishing` registers the one reader at boot (the shape of `pageCheckPort.ts`).
 */
export interface ReadingAction {
  /** `a1`, `a2`, …: how an answer names it. */
  id: string;
  kind: 'link' | 'form';
  label: string;
  /** Another page of this site, draft or live, that can be read next. */
  pageId?: string;
  /** The other website the link leads to: a visitor who follows it is gone. */
  leavesTo?: string;
  /** It leads somewhere that cannot be read as a page here: an e-mail or phone link, or a part
   *  of the site that is not a page. */
  notReadable?: true;
  /** It leads to a page that does not exist, also after the site's own redirects. */
  missing?: true;
}
/** Which kind of screen the visitor has. A section can be hidden, or stand elsewhere, on one. */
export type ReadingScreen = 'desktop' | 'mobile';
/** Where a link leads. `{}`: it stays on the page, or does nothing. */
export type LinkEnd = Pick<ReadingAction, 'pageId' | 'leavesTo' | 'notReadable' | 'missing'>;
export interface VisitorReading {
  pageId: string;
  title: string;
  version: number;
  /** Visitors can open it now. */
  live: boolean;
  /** Which words the page has now, shared sections included: another mark, other words. */
  mark: string;
  /** The page from top to bottom, in the pieces a visitor scrolls through. */
  parts: Array<{
    part: number; text: string;
    /** The section it is, counted from 1, and its first heading. Not set for the menu and the footer. */
    section?: { sectionId: string; n: number; heading: string };
  }>;
  actions: ReadingAction[];
  /** The page is longer than one reading holds: its long texts were shortened, with `[…]` there. */
  cut: boolean;
}
/** The page to read, handed over by `cms`, which holds it: `publishing` looks nothing up. */
export interface PageToRead {
  tenantId: string; orgId: string; pageId: string;
  title: string; version: number; live: boolean; mark: string;
  screen: ReadingScreen;
  sections: ReadonlyArray<{ sectionId: string; type: string; data: Record<string, unknown> }>;
  /** Shared sections filled in, so their forms are found. */
  drawnSections: PageToRead['sections'];
  /** Where a link leads, by its address as it stands on the page. */
  linkEnd: (href: string) => LinkEnd;
}
/** Null: it cannot be drawn. */
export type VisitorReader = (page: PageToRead) => Promise<VisitorReading | null>;

let reader: VisitorReader | null = null;
export function registerVisitorReader(fn: VisitorReader): void { reader = fn; }
export const readAsVisitor: VisitorReader = async (page) => (reader ? reader(page) : null);
