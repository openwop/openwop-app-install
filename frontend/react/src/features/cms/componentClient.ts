/** ADR 1365 — the organisation's own page components: reading them, and changing one. */
import { createContext, useContext, useEffect, useState } from 'react';
import { authedHeaders, fetchOpts } from '../../client/config.js';
import { asJson, base } from './cmsClient.js';
import type { ComponentDesign } from './componentDesign.js';

export interface PageComponent {
  componentId: string; orgId: string; name: string; retired?: true;
  /** The newest published version; 0 = never published. */
  version: number;
  revision: number;
  design: ComponentDesign;
  updatedAt: string;
}
export interface ComponentUse { kind: 'page' | 'draft' | 'shared'; id: string; title: string; version: number; live?: true; pageId?: string }
export interface PageComponentDetail extends PageComponent { uses: ComponentUse[]; changedSincePublish: boolean }
export interface UpdateOutcome { updated: { pageId: string; title: string; draftId?: string }[]; skipped: { pageId: string; title: string; reason: string; message?: string }[] }
/** `designs` holds every published version, by `<componentId>@<version>`. */
export interface ComponentSet { components: PageComponent[]; designs: Record<string, ComponentDesign> }

const url = (orgId: string, id = '', tail = ''): string => `${base(orgId)}/components${id ? `/${encodeURIComponent(id)}` : ''}${tail}`;
async function send<T>(method: 'GET' | 'POST' | 'PATCH', path: string, ctx: string, body?: object): Promise<T> {
  return asJson<T>(await fetch(path, fetchOpts({ method, headers: authedHeaders(body ? { 'content-type': 'application/json' } : {}), ...(body ? { body: JSON.stringify(body) } : {}) })), ctx);
}
export const listComponents = async (orgId: string): Promise<ComponentSet> => send('GET', url(orgId), 'listComponents');
export const getComponent = (orgId: string, id: string): Promise<PageComponentDetail> => send('GET', url(orgId, id), 'getComponent');
export const createComponent = (orgId: string, name: string, design: ComponentDesign): Promise<PageComponent> => send('POST', url(orgId), 'createComponent', { name, design });
export const saveComponent = (orgId: string, c: Pick<PageComponent, 'componentId' | 'revision'>, patch: { name?: string; design?: ComponentDesign; retired?: boolean }): Promise<PageComponent> =>
  send('PATCH', url(orgId, c.componentId), 'saveComponent', { ...patch, expectedRevision: c.revision });
export const publishComponent = (orgId: string, c: Pick<PageComponent, 'componentId' | 'revision'>): Promise<PageComponent> =>
  send('POST', url(orgId, c.componentId, '/publish'), 'publishComponent', { expectedRevision: c.revision });
export const updateComponentPages = (orgId: string, id: string, pageIds: string[]): Promise<UpdateOutcome> => send('POST', url(orgId, id, '/update-pages'), 'updateComponentPages', { pageIds });
export async function deleteComponent(orgId: string, id: string): Promise<void> {
  const res = await fetch(url(orgId, id), fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) await asJson<void>(res, 'deleteComponent');
}

export const componentsPath = (orgId: string, id?: string): string => `/cms/components/${encodeURIComponent(orgId)}${id ? `/${encodeURIComponent(id)}` : ''}`;

export interface ComponentsState extends ComponentSet { state: 'loading' | 'ready' | 'failed'; retry: () => void }
const NONE: ComponentsState = { components: [], designs: {}, state: 'loading', retry: () => undefined };
export const Components = createContext<ComponentsState>(NONE);
export const useComponents = (): ComponentsState => useContext(Components);

/** The design a component section names, or undefined while it is not known. */
export const designFor = (designs: ComponentSet['designs'], data: Readonly<Record<string, unknown>>): ComponentDesign | undefined => designs[`${String(data.ref)}@${String(data.version)}`];

/** Read once per organisation, and only when `wanted`. */
export function useComponentsOf(orgId: string, wanted: boolean): ComponentsState {
  const [got, setGot] = useState<{ orgId: string; set: ComponentSet | null }>({ orgId: '', set: null });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!wanted || !orgId) return undefined;
    let live = true;
    listComponents(orgId).then((set) => { if (live) setGot({ orgId, set }); }, () => { if (live) setGot({ orgId, set: null }); });
    return () => { live = false; };
  }, [orgId, wanted, tries]);
  const mine = got.orgId === orgId;
  return { ...(mine && got.set ? got.set : { components: [], designs: {} }), state: !mine ? 'loading' : got.set ? 'ready' : 'failed', retry: () => setTries((n) => n + 1) };
}
