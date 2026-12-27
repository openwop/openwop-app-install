/**
 * ADR 1275 (Campaign Studio CRM-03) — a contact's campaign touches, for features
 * that must not import `campaign-intel` (`crm` owns the contact and its access
 * check; `campaign-intel` owns touches and the campaign they map to, and imports
 * `email`, which imports `crm`, so a direct import would be a cycle).
 *
 * `campaign-intel` registers the reader at boot. With none registered (the feature
 * is not in the build) the answer is `null`, which the route reports as
 * `unavailable`, never as "no touches".
 *
 * Touches are read from the analytics events at request time (ADR 0956: there is
 * no derived touch store), so the analytics eraser and retention purger remain
 * the only copies to clean.
 */

export interface ContactTouch {
  at: string;
  /** The org whose page recorded the touch. */
  orgId: string;
  /** `email`, `paid:<platform>` for an ad click id, else the utm_medium (or `unknown`). */
  channel: string;
  /** The campaign the touch's utm_campaign maps to (the attribution resolver), or null. */
  campaignId: string | null;
  campaignName: string | null;
  utmCampaign?: string;
  source?: string;
  medium?: string;
  content?: string;
  /** `utm_id`: our reference to a published ad (ADR 0956 D6). */
  adRef?: string;
  clickIdKind?: string;
  /** The page the visitor landed on. */
  path?: string;
}

export interface ContactTouchReader {
  /** The touches of these sessions, oldest first, keeping only events from an org
   *  `orgAllowed` accepts. Consecutive identical touches in one session count once. */
  read(tenantId: string, sessions: ReadonlySet<string>, orgAllowed: (orgId: string) => boolean): Promise<ContactTouch[]>;
}

let reader: ContactTouchReader | null = null;

export function registerContactTouchReader(r: ContactTouchReader): void { reader = r; }

/** The touches, or `null` when no reader is registered (feature not in the build). */
export async function readContactTouches(tenantId: string, sessions: ReadonlySet<string>, orgAllowed: (orgId: string) => boolean): Promise<ContactTouch[] | null> {
  return reader ? reader.read(tenantId, sessions, orgAllowed) : null;
}

/** Test seam: run as a build without `campaign-intel`. Returns the restore. */
export function __withoutContactTouchReaderForTest(): () => void {
  const was = reader;
  reader = null;
  return () => { reader = was; };
}
