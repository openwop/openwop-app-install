import type { Section } from './cmsClient.js';

/** What the server refuses a section without. A text must have words; a list, an entry. */
const NEEDS: Partial<Record<Section['type'], readonly string[]>> = {
  hero: ['heading'], cta: ['label'], image: ['token'], form: ['formId'],
  productGrid: ['storeOrgId', 'productIds'],
  entityList: ['tenantId', 'typeName', 'titleField'],
  entityDetail: ['tenantId', 'typeName', 'titleField', 'entityId'],
  faq: ['items'], quotes: ['items'], comparison: ['columns', 'rows'],
  statusTable: ['columns', 'rows'], conversation: ['exchanges'], featureIndex: ['groups'], decisionTree: ['trees'],
  scheduleSim: ['milestones', 'decisions'], films: ['films'], allowanceGap: ['lines'], partyViews: ['parties'],
  stageChart: ['stages'], embed: ['src', 'title'],
};
const missing = (v: unknown): boolean => (Array.isArray(v) ? v.length === 0 : typeof v !== 'string' || v.trim() === '');

/** A section still being filled in: the server would refuse the page it is on. Its author
 *  is told which one, and the page waits to save itself. A shared section has no content
 *  of its own here. Not every rule the server has: a save it refuses still says why. */
export function isUnfinished(s: Section): boolean {
  if (s.ref) return false;
  const d = s.data as Record<string, unknown>;
  if (s.type === 'video') {
    const film = missing(d.youtubeUrl) || !missing(d.src);
    return ['title', 'description', ...(film ? ['src', 'poster', 'length'] : [])].some((k) => missing(d[k]));
  }
  if (s.type === 'faq') return !(Array.isArray(d.items) && (d.items as Array<{ q?: unknown; a?: unknown }>).some((i) => !missing(i?.q) && !missing(i?.a)));
  if (s.type === 'quotes') return !(Array.isArray(d.items) && (d.items as Array<{ quote?: unknown }>).some((i) => !missing(i?.quote)));
  return (NEEDS[s.type] ?? []).some((k) => missing(d[k]));
}
