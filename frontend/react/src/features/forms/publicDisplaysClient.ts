/** FRM-10 (ADR-1324) — the public read of the forms that may open over one page.
 *  No credentials: it is the same for every visitor. */
import { config } from '../../client/config.js';
import type { DisplayRule } from '../site/displayRules.js';

export interface PageDisplay extends DisplayRule { formId: string; formTitle: string }

/** A failed read opens nothing: an extra on the page must never break or delay it. */
export async function fetchPageDisplays(orgId: string, page: string): Promise<PageDisplay[]> {
  try {
    const res = await fetch(`${config.baseUrl}/host/openwop-app/public-forms/displays?${new URLSearchParams({ org: orgId, page }).toString()}`);
    if (!res.ok) return [];
    const body = (await res.json()) as { displays?: unknown };
    return Array.isArray(body.displays) ? (body.displays as PageDisplay[]) : [];
  } catch { return []; }
}
