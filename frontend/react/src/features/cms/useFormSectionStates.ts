/**
 * Campaign Studio PAG-12 — for the pre-publish checklist: is the form each form
 * section points at published? A form section stores a REFERENCE (`formId`, and the
 * form's org when it is not the page's), and the public page renders nothing when
 * that form is missing or still a draft, so a page can go live with its lead capture
 * silently absent.
 *
 * Read only while the checklist is open. One forms list per org referenced. The
 * answer is per SECTION:
 *  - `published` | `draft`: the form was found in its org's list;
 *  - `missing`: the list was read and the form is not in it;
 *  - `unknown`: the list could not be read (no access to that org, forms turned off,
 *    a network failure). Never reported as missing.
 * `undefined` while any list is still loading: the checklist then claims nothing.
 */
import { useEffect, useMemo, useState } from 'react';
import { listForms } from '../forms/formsClient.js';
import type { Section } from './cmsClient.js';

export type FormSectionState = 'published' | 'draft' | 'missing' | 'unknown';
export interface FormSectionRef { sectionId: string; orgId: string; formId: string }

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The form references on a page: `form` sections, and a hero whose picture is a form. */
export function formSectionRefs(sections: readonly Section[], pageOrgId: string): FormSectionRef[] {
  const out: FormSectionRef[] = [];
  for (const s of sections) {
    const d = (s.data ?? {}) as Record<string, unknown>;
    if (s.type !== 'form' && !(s.type === 'hero' && d.visual === 'form')) continue;
    const formId = text(d.formId);
    if (formId) out.push({ sectionId: s.sectionId, orgId: text(d.orgId) || pageOrgId, formId });
  }
  return out;
}

export function useFormSectionStates(pageOrgId: string, sections: readonly Section[], active: boolean): ReadonlyMap<string, FormSectionState> | undefined {
  const refs = useMemo(() => formSectionRefs(sections, pageOrgId), [sections, pageOrgId]);
  const key = JSON.stringify(refs);
  const [loaded, setLoaded] = useState<{ key: string; states: ReadonlyMap<string, FormSectionState> } | null>(null);

  useEffect(() => {
    if (!active) return;
    const wanted: FormSectionRef[] = JSON.parse(key) as FormSectionRef[];
    if (wanted.length === 0) { setLoaded({ key, states: new Map() }); return; }
    let current = true;
    const orgs = [...new Set(wanted.map((r) => r.orgId))];
    void Promise.all(orgs.map(async (orgId) => {
      try { return [orgId, new Map((await listForms(orgId)).map((f) => [f.formId, f.status]))] as const; }
      catch { return [orgId, null] as const; }
    })).then((lists) => {
      if (!current) return;
      const byOrg = new Map(lists);
      const states = new Map<string, FormSectionState>();
      for (const r of wanted) {
        const forms = byOrg.get(r.orgId);
        const status = forms?.get(r.formId);
        states.set(r.sectionId, !forms ? 'unknown' : status === undefined ? 'missing' : status === 'published' ? 'published' : 'draft');
      }
      setLoaded({ key, states });
    });
    return () => { current = false; };
  }, [active, key]);

  // An answer for an earlier set of references is not an answer for this one.
  return active && loaded?.key === key ? loaded.states : undefined;
}
